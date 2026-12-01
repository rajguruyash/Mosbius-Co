/**
 * One file policy per agent, used for its shell sandbox and, by the app, for every file tool it calls: the same
 * folders are writable either way, the same paths are never writable, and the same files are never readable.
 *
 * The CLIs run their file tools outside the shell sandbox, so the app checks those calls itself, at the tool check,
 * against the real location of the target: symbolic links are followed (even ones that point nowhere yet) and a file
 * with a second hard link is refused, since writing it may change a file somewhere else.
 */
import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

export interface FilePolicy {
  /** Folders the agent may write. */
  writable: string[];
  /** Never writable, whatever folder contains them. */
  protected: string[];
  /** Never readable: files holding credentials. */
  unreadable: string[];
  userHome: string;
}

/** Parts of the person's own home that run code, hold sign-ins or steer every later agent. */
const HOME_PROTECTED = [
  '.claude/settings.json', '.claude/settings.local.json', '.claude/CLAUDE.md', '.claude/hooks', '.claude/commands', '.claude/agents', '.claude/skills', '.claude/plugins', '.claude/output-styles', '.claude.json',
  '.codex', '.gemini', '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.bashrc', '.bash_profile', '.profile', '.gitconfig', '.config/git', '.ssh', 'Library/LaunchAgents'
];

/** Files the app itself writes in the hive and harness folders: agents read them, none may change them. */
export function protectedPaths(o: { appData: string; hiveRoot: string; harness: string; userHome?: string }): string[] {
  const home = o.userHome ?? homedir();
  return [
    o.appData,
    ...['bin', '.git', 'hooks.sock', 'registry.json', 'fleet.json', 'log.jsonl', 'cost-ledger.jsonl', 'PROTOCOL.md', 'COMMANDS.md', '.gitignore'].map((n) => join(o.hiveRoot, n)),
    join(o.harness, 'roster.json'), join(o.harness, 'roster-backups'),
    ...HOME_PROTECTED.map((p) => join(home, ...p.split('/')))
  ];
}

/** Temporary folders every program uses; both the shell sandbox and the file tools may write them. */
export function temporaryFolders(platform: NodeJS.Platform = process.platform): string[] {
  const out = [real(tmpdir())];
  if (platform !== 'win32') out.push(real('/tmp'));
  return [...new Set(out)];
}

/** Folders inside a project that configure CLIs or git, and so can make programs run outside the sandbox. */
const CONFIG_FOLDERS = new Set(['.claude', '.codex', '.gemini', '.git']);
const CONFIG_FILES = new Set(['.mcp.json']);
/** Where Claude Code keeps its own memory and plans: written by its file tools, outside the writable folders. */
const OWN_MEMORY = [/^\.claude\/projects\/[^/]+\/memory\//, /^\.claude\/plans\//, /^\.claude\/todos\//];

const foldCase = process.platform === 'darwin' || process.platform === 'win32';
const norm = (p: string): string => { const n = p.normalize('NFC'); return foldCase ? n.toLowerCase() : n; };
export function isWithin(child: string, parent: string): boolean {
  const c = norm(child), p = norm(parent).replace(new RegExp(`\\${sep}+$`), '');
  return c === p || c.startsWith(p + sep);
}

/** Where a path really leads: every symbolic link along it followed, including one whose target does not exist. */
export function real(path: string, depth = 0): string {
  const parts = resolve(path).split(sep);
  let current = parts[0] || sep;
  for (let i = 1; i < parts.length; i++) {
    const next = join(current, parts[i]);
    let stat;
    try { stat = lstatSync(next); }
    catch { return join(next, ...parts.slice(i + 1)); } // nothing below here exists
    if (stat.isSymbolicLink()) {
      if (depth > 40) throw new Error('too many symbolic links');
      current = real(resolve(current, readlinkSync(next)), depth + 1);
    } else current = next;
  }
  return current;
}

const expand = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);

function locate(policy: FilePolicy, target: string, cwd: string): string | null {
  const expanded = expand(target, policy.userHome);
  const absolute = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  try { return real(absolute); } catch { return null; }
}

export function writeRefusal(policy: FilePolicy, target: string, cwd: string): string | null {
  const where = locate(policy, target, cwd);
  if (!where) return `${target} cannot be checked`;
  const guarded = policy.protected.find((p) => isWithin(where, real(p)));
  if (guarded) return `${where} is protected: agents may not change it`;
  const inHome = isWithin(where, real(policy.userHome)) ? where.slice(real(policy.userHome).length + 1) : null;
  if (inHome && OWN_MEMORY.some((r) => r.test(inHome))) return null;
  const segments = norm(where).split(sep);
  if (segments.some((s) => CONFIG_FOLDERS.has(s)) || CONFIG_FILES.has(segments[segments.length - 1])) {
    return `${where} is a tool or git configuration: agents may not change it`;
  }
  if (!policy.writable.some((w) => isWithin(where, real(w)))) return `${where} is outside the folders this agent may write`;
  try {
    const stat = lstatSync(where);
    if (stat.isFile() && stat.nlink > 1) return `${where} has another hard link: writing it could change a file elsewhere`;
  } catch { /* a new file */ }
  return null;
}

export function readRefusal(policy: FilePolicy, target: string, cwd: string, search = false): string | null {
  const where = locate(policy, target, cwd);
  if (!where) return `${target} cannot be checked`;
  for (const secret of policy.unreadable) {
    const s = real(secret);
    // searching a folder reads the files inside it
    if (isWithin(where, s) || (search && isWithin(s, where))) return `${where} holds credentials: agents may not read it`;
  }
  return null;
}

/** The files a Codex patch changes, or null when it cannot be read. */
export function patchTargets(patch: string): string[] | null {
  const lines = patch.split('\n');
  const begin = lines.findIndex((l) => l.trim() === '*** Begin Patch');
  if (begin < 0) return null;
  const targets: string[] = [];
  for (const line of lines.slice(begin + 1)) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (m) targets.push(m[1]);
  }
  return targets.length ? targets : null;
}

// — for the sandboxes: the same rules as paths —

const withoutTemporary = (folders: string[]): string[] => {
  const temp = temporaryFolders().map(norm);
  return folders.filter((f) => f && !temp.includes(norm(f)));
};

/** Folders that may hold a repository or tool settings and are not worth walking into. */
/** Folders not walked: third-party code (node_modules, vendor), and the person's own ~/Library, never a project folder of that name. */
export const skipsFolder = (path: string, name: string = basename(path)): boolean => name === 'node_modules' || name === 'vendor' || (name === 'Library' && norm(dirname(path)) === norm(homedir()));
const kind = (p: string): 'folder' | 'file' | null => {
  try { return lstatSync(p).isDirectory() ? 'folder' : 'file'; } catch { return null; }
};

/** The tool settings as patterns, for a sandbox that matches them at any depth (Claude Code): a sub-project's settings
 *  would run programs the next time a tool is opened there. The CLI already refuses git hooks and git config. */
export function projectSettingsPatterns(writable: string[]): string[] {
  return [...new Set(withoutTemporary(writable))].filter((root) => !/[*?[\]{}]/.test(root)).flatMap((root) => [
    ...[...CONFIG_FOLDERS].filter((n) => n !== '.git').flatMap((n) => [join(root, n), `${root}/**/${n}`, `${root}/**/${n}/**`]),
    ...[...CONFIG_FILES].flatMap((n) => [join(root, n), `${root}/**/${n}`])
  ]);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'replace']);
const READ_TOOLS = new Set(['Read', 'read_file', 'view_image', 'read_many_files', 'Glob', 'Grep', 'glob', 'search_file_content']);
const PATH_KEYS = ['file_path', 'notebook_path', 'path', 'absolute_path'];
const SERVER_WRITES = /(^|_)(write|append|edit|create|move|copy|delete|remove|rename|mkdir|save|patch)(_|$)/i;
const SERVER_PATHS = ['path', 'file_path', 'filepath', 'destination', 'dest', 'target', 'source', 'to', 'new_path', 'directory', 'dir', 'paths'];

/** Why a tool call is refused by the file policy, or null when it may go ahead. */
export function toolRefusal(policy: FilePolicy, tool: string, input: unknown, cwd: string): string | null {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  // these run git in the CLI's own process, outside the sandbox, including the repository's hooks
  if (tool === 'EnterWorktree' || tool === 'ExitWorktree') return 'worktrees made by the CLI run outside the sandbox; use git in the shell instead';
  if ((tool === 'Agent' || tool === 'Task') && args.isolation === 'worktree') return 'a subagent worktree made by the CLI runs outside the sandbox; start the subagent without isolation';
  if (tool === 'apply_patch') {
    const patch = str(args.command) ?? str(args.input) ?? str(args.patch);
    const targets = patch ? patchTargets(patch) : null;
    if (!targets) return 'this patch could not be read, so what it changes cannot be checked';
    for (const t of targets) { const why = writeRefusal(policy, t, cwd); if (why) return why; }
    return null;
  }
  if (WRITE_TOOLS.has(tool)) {
    const target = PATH_KEYS.map((k) => str(args[k])).find(Boolean);
    return target ? writeRefusal(policy, target, cwd) : 'the file this tool would change is not named, so it cannot be checked';
  }
  if (READ_TOOLS.has(tool)) {
    const search = tool === 'Grep' || tool === 'Glob' || tool === 'glob' || tool === 'search_file_content';
    const targets = [...PATH_KEYS.map((k) => str(args[k])), ...(Array.isArray(args.paths) ? args.paths.map(str) : [])].filter((p): p is string => !!p);
    if (search && !targets.length) targets.push(cwd);
    for (const t of targets) { const why = readRefusal(policy, t, cwd, search); if (why) return why; }
    return null;
  }
  const server = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (server) {
    const [, name, operation] = server;
    const files = /file|fs\b|filesystem/i.test(name);
    const writes = SERVER_WRITES.test(operation);
    for (const key of SERVER_PATHS) {
      const values = (Array.isArray(args[key]) ? (args[key] as unknown[]) : [args[key]]).map(str).filter((p): p is string => !!p);
      for (const value of values) {
        // a file server's paths are files; elsewhere only a path that names a place on this machine is judged
        if (!files && !(value.startsWith('/') || value.startsWith('~'))) continue;
        const copyingFrom = /copy/i.test(operation) && key === 'source';
        const why = writes && !copyingFrom ? writeRefusal(policy, value, cwd) : readRefusal(policy, value, cwd);
        if (why) return why;
      }
    }
  }
  return null;
}
