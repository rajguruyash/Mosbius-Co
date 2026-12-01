/**
 * The two macOS sandboxes around a Codex agent (security/codexRuntime.ts holds the pieces around them).
 *
 * The command sandbox holds every command and file edit of the agent: Codex's own base rules, then the agent's file
 * policy. Git hooks, git settings and tool settings are never created or changed, at any depth, also through renames
 * and links, and nothing git would take for a new repository is made; there is no network; credential files and other
 * processes' environments cannot be read.
 *
 * The jail holds the Codex program itself: it may start only itself and the app's helper, changes only its own state and
 * temporary folder, and cannot open apps, send Apple events or create background jobs. So nothing runs outside the
 * command sandbox, and no file of the person's changes, even if Codex ignored the setting that sends commands there.
 *
 * Paths are compared where they really lead (symbolic links followed). These only read the disk and return text.
 */
import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CODEX_BASE_POLICY } from './codexBasePolicy';
import { isWithin, real } from './filePolicy';

/** An agent working in a git worktree: the shared git folder, its own part of it, and branches checked out elsewhere. */
export interface WorktreeGit { common: string; own: string; worktree: string; protectedBranches: string[] }

export interface CommandSandbox {
  /** Folders the agent may write. */
  writable: string[];
  /** Never writable, whatever folder holds them. */
  protected: string[];
  /** Never readable. `*` matches within one name. */
  unreadable: string[];
  /** The agent's fence: how Halt and Pause find everything its sandbox started (security/agentProcesses.ts). */
  fence?: { allow: string; deny: string } | null;
  git?: WorktreeGit | null;
}

export interface Jail {
  /** The Codex program (the native one, not a script that starts it). */
  codex: string;
  /** The app's helper: Codex's route to the command server and the app's hooks. */
  helper: string;
  codexHome: string;
  writable: string[];
  /** Files and folders Codex's home links to that Codex keeps its state in (see codexStateTargets). */
  stateTargets: { files: string[]; folders: string[] };
  /** Shared files it may write but not replace or remove: macOS's own locks. */
  lockFiles?: string[];
  protected: string[];
  unreadable: string[];
  /** Codex's own settings and its way to the app, readable although the rules above keep every agent's away. */
  own: string[];
}

export function seatbeltString(path: string): string {
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error(`${JSON.stringify(path)} cannot be used in a sandbox rule`);
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** A path inside a pattern rule. A double quote cannot be written there, so such a path is refused. */
function patternPath(path: string): string {
  if (/["\u0000-\u001f\u007f]/.test(path)) throw new Error(`${JSON.stringify(path)} cannot be used in a sandbox rule`);
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const pattern = (source: string): string => `(regex #"${source}")`;

/** Both the name given and where it really leads, so a rule holds through links. */
const both = (path: string): string[] => [...new Set([path, real(path)])];
const subpaths = (paths: string[]): string => paths.flatMap(both).map((p) => `(subpath ${seatbeltString(p)})`).join(' ');

/** A pattern rule matches where a file really is, so the fixed start of a glob is also followed through links. */
function spellings(glob: string): string[] {
  const cut = glob.lastIndexOf('/', glob.indexOf('*'));
  return [...new Set([glob, `${real(glob.slice(0, cut) || '/')}${glob.slice(cut)}`])];
}

/** A deny rule for paths, where a `*` matches within one name. */
function deny(operation: string, paths: string[]): string[] {
  const exact = paths.filter((p) => !p.includes('*'));
  const globs = paths.filter((p) => p.includes('*')).flatMap(spellings).map((p) => pattern(`^${p.split('*').map(patternPath).join('[^/]*')}($|/)`));
  const rules = [...(exact.length ? [subpaths(exact)] : []), ...globs];
  return rules.length ? [`(deny ${operation} ${rules.join(' ')})`] : [];
}

/** Folders between a writable folder and a protected path inside it: renaming one would carry the path off its rule. */
function ancestorsToHold(writable: string[], guarded: string[]): string[] {
  const out = new Set<string>();
  for (const root of writable.map((w) => real(w))) {
    for (const target of guarded.flatMap(both)) {
      if (!isWithin(target, root) || target === root) continue;
      for (let dir = dirname(target); dir !== root && isWithin(dir, root); dir = dirname(dir)) out.add(dir);
    }
  }
  return [...out];
}

/** Git hooks and settings, and CLI settings that run programs, wherever they are. */
const ANY_DEPTH = [
  `(deny file-write* ${[pattern('/\\.git$'), pattern('/\\.git/hooks($|/)'), pattern('/\\.git/config(\\.worktree)?(\\.lock)?$'), pattern('/\\.git/modules/(.*/)?(config|hooks)($|/)')].join(' ')})`,
  `(deny file-write* ${[pattern('/\\.(claude|codex|gemini|agents)($|/)'), pattern('/\\.(mcp\\.json|claude\\.json)$')].join(' ')})`
];

const FILE_OR_LINK = '(require-any (vnode-type REGULAR-FILE) (vnode-type SYMLINK))';
const unless = (source: string): string => `(require-not ${pattern(source)})`;

/**
 * Git takes any folder holding a HEAD file (with objects and refs, or a `commondir` file saying where they are) for a
 * repository, and runs what its settings and hooks name. So a HEAD file is made only where git itself keeps one. Inside
 * a git folder no settings file, hooks or pointer to another repository is made, the pointers between a repository and
 * its worktrees stay as they are, and the folders that may hold a HEAD are not moved elsewhere. Branches with such names
 * (feature/config, hooks/usage) still work. The sandbox compares names as the disk does, so any case is covered.
 * `folders` are patterns that end with a git folder's name.
 */
function repositoryRules(folders: string[]): string[] {
  // where git keeps one: the repository's and a worktree's (with their logs), a remote's default branch, and a
  // submodule's, though never among a submodule's branches, objects or unfinished work
  const heads = folders.flatMap((git) => [
    unless(`${git}/(logs/|worktrees/[^/]+/(logs/)?)?HEAD$`),
    unless(`${git}/(modules/.*/)?(logs/)?refs/remotes/[^/]+/HEAD$`),
    `(require-not (require-all ${pattern(`${git}/modules/(.*/)?HEAD$`)} ${unless(`${git}/modules/(.*/)?(refs|objects|rebase-merge|rebase-apply|sequencer)/`)}))`
  ]);
  return [
    // writing too: a file already called head could be turned into one
    `(deny file-write-create file-write-data (require-all ${pattern('/HEAD$')} ${FILE_OR_LINK} ${heads.join(' ')}))`,
    ...folders.flatMap((git) => [
      // no new git folder for a worktree or submodule: a prepared one moved there would bring its settings and hooks
      `(deny file-write-create (require-all (vnode-type DIRECTORY) ${pattern(`${git}/((modules/.*/)?worktrees(/[^/]+)?|modules(/[^/]+)?)$`)} ${unless('/refs/')}))`,
      // settings and the way to another repository
      `(deny file-write-create (require-all ${pattern(`${git}/(.*/)?(config|commondir)$`)} ${FILE_OR_LINK} ${unless('/refs/(heads|tags)/(.*/)?(config|commondir)$')} ${unless('/refs/remotes/[^/]+/(.*/)(config|commondir)$')}))`,
      `(deny file-write-create (require-all ${pattern(`${git}/(.*/)?hooks($|/)`)} ${unless('/refs/(heads|tags)/')} (require-not (require-all (vnode-type REGULAR-FILE) ${pattern('/refs/remotes/[^/]+/(.*/)?hooks$')}))))`,
      // removing one is left to git (pruning a deleted worktree); making or rewriting one is not
      `(deny file-write-create file-write-data ${pattern(`${git}/(modules/.*/)?(worktrees/[^/]+/)?(commondir|gitdir|config\\.worktree)(\\.lock)?$`)})`,
      `(deny file-write-unlink (require-all (vnode-type DIRECTORY) ${pattern(`${git}/((logs/)?refs(/remotes(/[^/]+)?)?|logs|worktrees(/[^/]+(/logs)?)?)$`)}))`,
      `(deny file-write-unlink (require-all (vnode-type DIRECTORY) ${pattern(`${git}/modules(/|$)`)} ${unless(`${git}/modules/(.*/)?(refs/(heads|tags|remotes/[^/]+)/.+|objects/.+|(rebase-merge|rebase-apply|sequencer)(/.*)?)$`)}))`
    ])
  ];
}

/**
 * A worktree shares its repository: the agent may add stored objects and move its own branches, never change, replace
 * or remove stored objects, move branches checked out elsewhere (yours, other agents'), rewrite the packed branch
 * list, or touch settings, hooks and the links between the worktree and its repository.
 */
function worktreeRules(git: WorktreeGit): string[] {
  const common = real(git.common), own = real(git.own), tree = real(git.worktree);
  const at = (...p: string[]): string => `(literal ${seatbeltString(join(...p))})`;
  const branch = (b: string): string => ['refs/heads', 'logs/refs/heads'].flatMap((folder) => [at(common, folder, b), at(common, folder, `${b}.lock`)]).join(' ');
  // macOS sandbox patterns know no counted repeats: two hex folders, then the rest of the name
  const objects = pattern(`^${patternPath(common)}/objects/([0-9a-f][0-9a-f]/[0-9a-f]+|pack/pack-[0-9a-f]+\\.(pack|idx|rev|bitmap|keep))$`);
  return [
    // git takes the packed list's lock for many ordinary changes, so only the list itself is held still
    `(allow file-write* ${[join(common, 'objects'), join(common, 'refs'), join(common, 'logs'), own].map((p) => `(subpath ${seatbeltString(p)})`).join(' ')} ${at(common, 'packed-refs.lock')})`,
    `(deny file-write* ${at(common, 'packed-refs')} ${at(common, 'config')} ${at(own, 'config.worktree')} ${at(own, 'gitdir')} ${at(own, 'commondir')} ${at(tree, '.git')} (subpath ${seatbeltString(join(common, 'hooks'))}))`,
    ...(git.protectedBranches.length ? [`(deny file-write* ${git.protectedBranches.map(branch).join(' ')})`] : []),
    `(deny file-write-data file-write-mode file-write-unlink ${objects})`
  ];
}

export function commandProfile(s: CommandSandbox): string {
  const holds = ancestorsToHold(s.writable, s.protected.filter((p) => !p.includes('*')));
  // a worktree's repository may keep its git folder under another name (a bare repository's worktree)
  const common = s.git ? real(s.git.common) : null;
  const gitFolders = ['/\\.git', ...(common && basename(common).toLowerCase() !== '.git' ? [`^${patternPath(common)}`] : [])];
  return [
    CODEX_BASE_POLICY,
    '; the app\'s rules for this agent',
    // other processes' environments hold secrets (Codex carries the integration pass in its own): a command learns which
    // processes exist, and the details only of those in its own sandbox
    '(deny process-info*)',
    '(allow process-info-listpids)',
    '(allow process-info* (target same-sandbox))',
    '(allow file-read* file-test-existence file-map-executable (subpath "/"))',
    ...deny('file-read*', s.unreadable),
    ...(s.writable.length ? [`(allow file-write* ${subpaths(s.writable)})`] : []),
    ...deny('file-write*', s.protected),
    ...(holds.length ? [`(deny file-write-unlink ${holds.map((p) => `(literal ${seatbeltString(p)})`).join(' ')})`] : []),
    ...(s.git ? worktreeRules(s.git) : []),
    // after every rule that protects the folder holding the fences
    ...(s.fence ? [`(allow file-write* (subpath ${seatbeltString(real(s.fence.allow))}))`] : []),
    // after every rule that allows writing, the fence's too: what is made there could be moved into a project
    ...ANY_DEPTH,
    ...repositoryRules(gitFolders),
    // a hard link would give a protected file a second, unprotected name
    '(deny file-link)',
    ''
  ].join('\n');
}

/** Codex keeps state in its home, and its home links the sign-in and sessions to the person's own Codex folder. */
export function codexStateTargets(home: string): Jail['stateTargets'] {
  const files: string[] = [], folders: string[] = [];
  for (const [name, list] of [['auth.json', files], ['sessions', folders], ['archived_sessions', folders]] as const) {
    try { if (lstatSync(join(home, name)).isSymbolicLink()) list.push(real(join(home, name))); }
    catch { /* not there */ }
  }
  return { files, folders };
}

export function jailProfile(j: Jail): string {
  const home = patternPath(real(j.codexHome));
  const state = [
    pattern(`^${home}/(sessions|archived_sessions|log|logs|shell_snapshots|tmp|\\.tmp|memories|sqlite)($|/)`),
    pattern(`^${home}/(history\\.jsonl|models_cache\\.json|version\\.json|installation_id|auth\\.json|[^/]*\\.sqlite(-wal|-shm|-journal)?|\\.[a-z_]+_migration)$`),
    ...j.stateTargets.files.map((f) => `(literal ${seatbeltString(f)})`),
    ...j.stateTargets.folders.map((f) => `(subpath ${seatbeltString(f)})`)
  ];
  return [
    '(version 1)',
    '; Codex itself: its network and reading are as before; it starts only itself and the app\'s helper',
    '(allow default)',
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny job-creation)',
    '(deny process-exec*)',
    `(allow process-exec* ${[j.codex, j.helper].flatMap(both).map((p) => `(literal ${seatbeltString(p)})`).join(' ')})`,
    '(deny file-write*)',
    `(allow file-write* ${[...(j.writable.length ? [subpaths(j.writable)] : []), ...state, '(literal "/dev/null")', '(regex #"^/dev/tty")'].join(' ')})`,
    ...(j.lockFiles?.length ? [`(allow file-write-data file-write-create ${j.lockFiles.map((f) => `(literal ${seatbeltString(f)})`).join(' ')})`] : []),
    ...deny('file-write*', j.protected),
    ...deny('file-read*', j.unreadable),
    ...(j.own.length ? [`(allow file-read* ${subpaths(j.own)})`] : []),
    ''
  ].join('\n');
}
