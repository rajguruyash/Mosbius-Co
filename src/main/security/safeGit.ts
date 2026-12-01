/**
 * Every git command the app runs itself: the Git panel, agent worktrees, the hive's history, and the git tool server it
 * runs for agents. A repository is something an agent may have written, so neither its configuration, hooks or
 * attributes nor anything in the environment may run a program here:
 *
 *   - the environment: no GIT_* variables, pager or editor of anyone's, and only absolute PATH entries;
 *   - settings given on the command line, which win over every file: no hooks, no file watcher, no pager or editor,
 *     no network transport, no signing or signature checks, no credential helper, submodules not entered;
 *   - programs the repository names for itself (filter, merge and diff drivers) are blanked; the ones the person set up
 *     in their own git settings (Git LFS, say) still run;
 *   - on a Mac, git runs inside a sandbox that lets it start no program but git (and those) and reach no network, so
 *     a setting this list misses, or a newer git adds, cannot start anything either.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface Command { file: string; args: string[]; env: NodeJS.ProcessEnv }

const SANDBOX = '/usr/bin/sandbox-exec';

/** Settings that make git run a program or reach out, switched off. */
const SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.pager', 'cat'], ['core.editor', 'true'], ['sequence.editor', 'true'],
  ['core.askPass', ''], ['core.sshCommand', 'false'], ['credential.helper', ''],
  ['protocol.allow', 'never'], ['protocol.ext.allow', 'never'], ['protocol.file.allow', 'never'],
  ['commit.gpgSign', 'false'], ['tag.gpgSign', 'false'], ['log.showSignature', 'false'], ['gpg.program', 'false'], ['gpg.ssh.program', 'false'], ['gpg.x509.program', 'false'],
  ['submodule.recurse', 'false'], ['diff.ignoreSubmodules', 'dirty'], ['status.submoduleSummary', 'false'],
  ['core.alternateRefsCommand', 'false']
];

/** A repository's own settings that name programs: set to nothing (and a required filter made optional). */
const REPOSITORY_PROGRAMS = /^(filter\..+\.(clean|smudge|process|required)|merge\..+\.driver|diff\..+\.(command|textconv)|diff\.external)$/i;
const USER_FILTERS = /^filter\..+\.(clean|smudge|process)$/i;

/** The environment git gets: the app's, without anything that steers git or names a program for it. */
export function gitEnvironment(source: NodeJS.ProcessEnv, own: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^GIT_/i.test(key) || ['PAGER', 'EDITOR', 'VISUAL', 'SSH_ASKPASS', 'LESSOPEN', 'LESSCLOSE'].includes(key.toUpperCase())) continue;
    env[key] = value;
  }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = (env[pathKey] ?? '').split(delimiter).filter((p) => isAbsolute(p)).join(delimiter);
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true' });
  // the app's own repository takes nothing from the machine's or the person's git settings either
  if (own) Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' });
  return env;
}

interface GitProgram { bin: string; shim: string; execPath: string }
const programs = new Map<string, GitProgram>();

/** A program found on the absolute entries of a PATH. */
export function onPath(name: string, path: string): string | undefined {
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of path.split(delimiter).filter((p) => isAbsolute(p))) {
    for (const n of names) { const p = join(dir, n); if (existsSync(p)) return p; }
  }
  return undefined;
}

/** git itself. On a Mac /usr/bin/git only forwards to the developer tools' git, so that one is run directly. */
export function gitProgram(env: NodeJS.ProcessEnv): GitProgram {
  const path = env.PATH ?? env.Path ?? '';
  const known = programs.get(path);
  if (known && existsSync(known.bin)) return known;
  const shim = onPath('git', path) ?? onPath('git', ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(delimiter)) ?? 'git';
  const execPath = String(spawnSync(shim, ['--exec-path'], { env, encoding: 'utf8', timeout: 8000 }).stdout ?? '').trim();
  const direct = execPath ? resolve(execPath, '..', '..', 'bin', process.platform === 'win32' ? 'git.exe' : 'git') : '';
  const program = { shim, execPath, bin: process.platform === 'darwin' && direct && existsSync(direct) ? direct : shim };
  programs.set(path, program);
  return program;
}

const quoted = (p: string): string => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const withReal = (p: string): string[] => { try { return [...new Set([p, realpathSync(p)])]; } catch { return [p]; } };

/** The Mac sandbox for a command: it may start only what is listed, and has no network. */
export function sandboxProfile(allowed: { files?: string[]; folders?: string[] }): string {
  const rules = [
    ...(allowed.files ?? []).flatMap(withReal).map((p) => `(literal ${quoted(p)})`),
    ...(allowed.folders ?? []).flatMap(withReal).map((p) => `(subpath ${quoted(p)})`)
  ];
  return ['(version 1)', '(allow default)', '(deny network*)', '(deny process-exec*)', `(allow process-exec* ${rules.join(' ')})`].join('\n');
}

export const sandboxAvailable = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX);

/** What the person's own filters need in order to run: the programs, and the shell git runs them through. */
export function filterPrograms(commands: string[], env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const command of commands) {
    const first = command.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    const name = first?.[1] ?? first?.[2] ?? first?.[3];
    if (!name) continue;
    const file = isAbsolute(name) ? name : onPath(name, env.PATH ?? '');
    if (file) out.push(file);
    if (/\s/.test(command.trim())) out.push('/bin/sh', '/bin/bash');
  }
  return [...new Set(out)];
}

export interface RepositorySettings {
  /** Overrides that blank the repository's own programs. */
  overrides: Array<[string, string]>;
  /** The person's own filter commands (system and global settings). */
  userFilters: string[];
}

/** The switches as variables, which every git a program starts reads. */
function asVariables(env: NodeJS.ProcessEnv, settings: ReadonlyArray<readonly [string, string]>): void {
  env.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
}

/** The environment for another tool the app runs that calls git itself (gh): cleaned, with the switches for its git. */
export function toolEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = gitEnvironment(source, false);
  asVariables(env, SETTINGS);
  return env;
}

/** Read what `git config --list --show-scope -z` printed. */
export function readSettings(listing: string): RepositorySettings {
  const parts = listing.split('\0');
  const overrides = new Map<string, string>();
  const userFilters: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    const at = parts[i + 1].indexOf('\n');
    const key = at < 0 ? parts[i + 1] : parts[i + 1].slice(0, at);
    const value = at < 0 ? '' : parts[i + 1].slice(at + 1);
    if (scope === 'system' || scope === 'global') { if (USER_FILTERS.test(key) && value) userFilters.push(value); continue; }
    if (scope === 'command' || !REPOSITORY_PROGRAMS.test(key)) continue;
    // a name holding `=` cannot be set on the command line: refuse rather than leave it in force
    if (key.includes('=')) throw new Error('this repository names a git driver the app cannot switch off');
    overrides.set(key, /\.required$/i.test(key) ? 'false' : '');
  }
  return { overrides: [...overrides], userFilters };
}

const flags = (settings: ReadonlyArray<readonly [string, string]>): string[] => settings.flatMap(([k, v]) => ['-c', `${k}=${v}`]);

function command(program: GitProgram, args: string[], env: NodeJS.ProcessEnv, extra: string[]): Command {
  if (!sandboxAvailable()) return { file: program.bin, args, env };
  const profile = sandboxProfile({ files: [program.bin, program.shim, ...extra], folders: program.execPath ? [program.execPath] : [] });
  return { file: SANDBOX, args: ['-p', profile, program.bin, ...args], env };
}

/** A command on the app's own repository (the hive's history). `identity` settings are added after the switches. */
export function ownRepositoryGit(args: string[], source: NodeJS.ProcessEnv = process.env): Command {
  const env = gitEnvironment(source, true);
  return command(gitProgram(env), [...flags(SETTINGS), ...args], env, []);
}

/** A command on a person's or an agent's repository: its settings are read first, and its own programs switched off. */
export async function repositoryGit(cwd: string, args: string[], source: NodeJS.ProcessEnv = process.env): Promise<Command> {
  const env = gitEnvironment(source, false);
  const program = gitProgram(env);
  const list = command(program, [...flags(SETTINGS), 'config', '--list', '--show-scope', '-z'], env, []);
  const settings = readSettings(await output(list, cwd));
  return command(program, [...flags(SETTINGS), ...flags(settings.overrides), ...args], env, filterPrograms(settings.userFilters, env));
}

/** The standard output of a command; empty when it fails (a folder that is no repository has nothing to switch off). */
function output(run: Command, cwd: string): Promise<string> {
  return new Promise((done) => {
    const child = spawn(run.file, run.args, { cwd, env: run.env, stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stdout?.on('data', (d) => { text += d.toString(); });
    child.on('error', () => { clearTimeout(timer); done(''); });
    child.on('close', (code) => { clearTimeout(timer); done(code === 0 ? text : ''); });
  });
}

/**
 * The git tool server the app runs for an agent calls git itself, and its library runs commit hooks on its own. It gets
 * the same switches (as variables, which every git it starts reads), and on a Mac the whole server runs in a sandbox
 * that lets it start nothing but its own Python and git. Without that Python the server does not start there.
 */
export function gitServerLaunch(
  launch: { command: string; args: string[]; env: Record<string, string>; cwd: string },
  python: { executable: string; prefix: string } | undefined
): { command: string; args: string[]; env: Record<string, string> } | undefined {
  if (sandboxAvailable() && !python) return undefined;
  const env = gitEnvironment(launch.env, false) as Record<string, string>;
  const program = gitProgram(env);
  const listed = spawnSync(program.bin, [...flags(SETTINGS), 'config', '--list', '--show-scope', '-z'], { cwd: launch.cwd, env, encoding: 'utf8', timeout: 8000 });
  const repository = readSettings(listed.status === 0 ? listed.stdout : '');
  asVariables(env, [...SETTINGS, ...repository.overrides]);
  env.GIT_PYTHON_GIT_EXECUTABLE = program.bin;
  if (!sandboxAvailable() || !python) return { command: launch.command, args: launch.args, env }; // not a Mac: switches only
  const profile = sandboxProfile({
    files: [program.bin, program.shim, ...filterPrograms(repository.userFilters, env)],
    folders: [program.execPath, python.prefix, resolve(python.executable, '..', '..')].filter(Boolean)
  });
  // Python runs the server's script directly: an installed script's first line may start a shell, which is not allowed
  return { command: SANDBOX, args: ['-p', profile, python.executable, launch.command, ...launch.args], env };
}
