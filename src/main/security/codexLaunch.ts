/**
 * Turning a Codex launch on macOS into a sandboxed one: the jail around Codex, the command server's sandbox and
 * environment, and the settings in the agent's Codex home. If any piece cannot be had, Codex is not started: there is no
 * unsandboxed fallback.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { before } from '../../shared/agentPosture';
import type { SandboxFence } from './agentProcesses';
import type { NativeCodex } from './codexBinary';
import { commandProfile, codexStateTargets, jailProfile, type WorktreeGit } from './codexSandbox';
import type { CodexRuntime, PreparedCodexAgent } from './codexRuntime';
import { real } from './filePolicy';

/** The agent's file policy, as the hive set it up. */
export interface CodexPolicy {
  cwd: string;
  /** The agent's own folder in the hive (writable); the command server keeps its state there. */
  agentDir: string;
  writable: string[];
  protected: string[];
  unreadable: string[];
  fence: SandboxFence;
}

export interface CodexLaunchRequest {
  agentId: string;
  command: string;
  args: string[];
  /** The values the app adds to the terminal's environment for this agent. */
  env: Record<string, string>;
  autoMode: boolean;
}

export interface CodexLaunchDeps {
  helper: () => string | null;
  /** Where `command` really is (the terminal's own lookup). */
  resolve: (command: string) => string;
  native: (path: string) => NativeCodex | null;
  /** Whether this Codex program passed the app's offline test (security/codexSelfTest.ts). */
  trusted: (codex: NativeCodex) => Promise<{ ok: true } | { ok: false; why: string }>;
  policy: (agentId: string) => CodexPolicy | null;
  /** The whole environment the terminal would give the agent. */
  environment: (env: Record<string, string>) => Record<string, string>;
  /** The worktree the folder belongs to, or null when it is not a linked worktree. */
  worktree: (cwd: string) => Promise<WorktreeGit | null>;
  runtime: CodexRuntime;
  writeHome: (home: string, prepared: PreparedCodexAgent, cwd: string) => void;
  userShell?: () => string;
}

export type CodexLaunch =
  | { ok: true; command: string; args: string[]; env: Record<string, string> }
  | { ok: false; error: string };

/**
 * macOS's lock for the certificate store it keeps in the person's cache folder: checking a server's certificate writes
 * it, so Codex may write that one file besides its own folders.
 */
function certificateLock(): string {
  const cache = execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim();
  return join(real(cache), 'mds', 'mds.lock');
}

const refused = (why: string): CodexLaunch => ({ ok: false, error: `Codex was not started: ${why} Nothing runs without the app's sandbox.` });

/** An agent whose folders and rules the app could not set up has no sandbox, so its Codex is not started either. */
export const codexNotSetUp = (why?: string): CodexLaunch =>
  refused(why ? `setting up the agent's folders and rules failed (${why}).` : 'the agent\'s folders and rules are not set up (choose a harness folder first).');

/** Credentials never go to commands in their environment. */
const SECRET = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i;

export async function sandboxCodex(deps: CodexLaunchDeps, r: CodexLaunchRequest): Promise<CodexLaunch> {
  // commands would run wherever that server is
  if (r.args.some((a) => a === '--remote' || a.startsWith('--remote='))) return refused('it was told to use a remote Codex server (--remote), where the app\'s sandbox does not apply.');
  const helper = deps.helper();
  if (!helper) return refused('the app\'s helper for Codex is missing (a source checkout needs Apple\'s command line tools to build it).');
  const codex = deps.native(deps.resolve(r.command));
  if (!codex) return refused('the app can only sandbox the Codex program itself, and could not find it behind this command.');
  const tested = await deps.trusted(codex);
  if (!tested.ok) return refused(`this Codex version did not pass the app's safety test: ${tested.why}.`);
  const policy = deps.policy(r.agentId);
  if (!policy) return refused('the agent\'s file rules are not set up.');
  const home = r.env.CODEX_HOME;
  if (!home) return refused('the agent has no Codex folder of its own.');
  if (deps.runtime.homeInUse(home, r.agentId)) return refused('another running agent is using this Codex session. Stop that agent first.');
  const git = await deps.worktree(policy.cwd);

  const execHome = join(policy.agentDir, 'codex-exec');
  const privatePaths = deps.runtime.privatePaths();
  const signIn = [join(home, 'auth.json'), ...codexStateTargets(home).files];
  const lock = certificateLock();
  const full = deps.environment(r.env);
  const serverEnv: Record<string, string> = Object.fromEntries(Object.entries(full).filter(([name]) => !SECRET.test(name)));
  Object.assign(serverEnv, {
    CODEX_HOME: execHome,
    SHELL: deps.userShell?.() || process.env.SHELL || '/bin/zsh',
    PATH: [...codex.pathDirs, serverEnv.PATH ?? ''].filter(Boolean).join(':')
  });
  if (git) {
    // a worktree shares its repository, where cleaning up stored objects is refused: git is told not to try
    const n = Number(serverEnv.GIT_CONFIG_COUNT) || 0;
    Object.assign(serverEnv, { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'gc.auto', [`GIT_CONFIG_VALUE_${n}`]: '0' });
  }
  const prepared = await deps.runtime.prepare({
    agentId: r.agentId,
    codex: codex.program,
    helper,
    codexHome: home,
    workdir: policy.cwd,
    serverEnv,
    fence: policy.fence,
    commandProfile: commandProfile({
      writable: [...policy.writable, execHome], protected: [...policy.protected, ...privatePaths],
      unreadable: [...policy.unreadable, ...privatePaths, ...signIn], fence: policy.fence, git
    }),
    // not the system's temporary folders: if Codex ignored its command server, its own edits would reach them
    jailProfile: ({ socketDir, temporary }) => jailProfile({
      codex: codex.program, helper, codexHome: home,
      writable: [temporary], lockFiles: [lock], stateTargets: codexStateTargets(home),
      protected: [socketDir], unreadable: policy.unreadable,
      own: [join(home, 'config.toml'), join(home, 'environments.toml'), socketDir, temporary]
    })
  });
  deps.writeHome(home, prepared, policy.cwd);

  const asks = r.args.some((a) => a === '-a' || a === '--ask-for-approval' || a.startsWith('--ask-for-approval='));
  return {
    ok: true,
    command: '/usr/bin/sandbox-exec',
    // Codex's own sandbox is off: macOS allows one per process, and the commands run in the app's. The app's hooks stay
    // on whatever the person's own Codex settings say
    args: ['-f', prepared.jail, codex.program, ...before(r.args, ['-s', 'danger-full-access', '-c', 'features.shell_snapshot=false', '-c', 'features.hooks=true',
      // with automatic mode off, Codex asks before anything it does not know to be harmless
      ...(!r.autoMode && !asks ? (r.args[0] === 'exec' ? ['-c', 'approval_policy="untrusted"'] : ['-a', 'untrusted']) : [])])],
    // Codex's own; commands get theirs from the command server's environment
    env: { ...r.env, SHELL: helper, TMPDIR: prepared.temporary }
  };
}
