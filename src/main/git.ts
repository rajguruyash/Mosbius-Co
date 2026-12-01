import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openForRead, safeResolve } from './fs';
import { repositoryGit, type Command } from './security/safeGit';
import { real } from './security/filePolicy';

/** Run git in `cwd` with `args`. Returns stdout text or an error. Nothing the repository or the environment names
 *  can run (security/safeGit.ts). */
/**
 * For a folder in a linked worktree: the shared git folder, the worktree's own part of it, and the branches checked out
 * in other worktrees (a sandboxed agent may not move those). Null for any other folder.
 */
export async function linkedWorktree(cwd: string): Promise<{ common: string; own: string; worktree: string; protectedBranches: string[] } | null> {
  const dirs = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir', '--show-toplevel']);
  if (!dirs.ok) return null;
  const [common, own, top] = dirs.stdout.split('\n').map((s) => s.trim());
  if (!common || !own || !top || real(common) === real(own)) return null;
  const list = await runGit(cwd, ['worktree', 'list', '--porcelain']);
  if (!list.ok) throw new Error(`the worktree's branches could not be listed: ${list.error}`);
  const protectedBranches: string[] = [];
  let tree = '';
  for (const line of list.stdout.split('\n')) {
    if (line.startsWith('worktree ')) tree = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/') && real(tree) !== real(top)) protectedBranches.push(line.slice('branch refs/heads/'.length));
  }
  return { common, own, worktree: top, protectedBranches };
}

async function runGit(cwd: string, args: string[], timeoutMs = 8000): Promise<{
  ok: true; stdout: string;
} | { ok: false; error: string }> {
  let run: Command;
  try { run = await repositoryGit(cwd, args); } catch (e) { return { ok: false, error: (e as Error).message }; }
  return new Promise((resolve) => {
    const proc = spawn(run.file, run.args, { cwd, env: run.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* noop */ }
    }, timeoutMs);
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', e => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
    proc.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true, stdout });
      else resolve({ ok: false, error: stderr.trim() || `git exited ${code}` });
    });
  });
}

export interface GitBranchInfo {
  current: string | null;
  detached: boolean;
}
export interface GitStatusEntry {
  path: string;
  index: string;   // staged status char
  worktree: string; // unstaged status char
  oldPath?: string; // rename/copy source, when the record carries one
}
export interface GitStatus {
  staged: GitStatusEntry[];
  unstaged: GitStatusEntry[];
  untracked: string[];
}
export interface GitCommit {
  sha: string;
  shortSha: string;
  parents: string[];
  subject: string;
  author: string;
  time: number; // unix seconds
  refs: string[]; // branch/tag refs
}
export interface GitAheadBehind {
  ahead: number;
  behind: number;
  upstream: string | null;
}

export async function getBranch(cwd: string): Promise<GitBranchInfo | { error: string }> {
  const head = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!head.ok) return { error: head.error };
  const name = head.stdout.trim();
  if (name === 'HEAD') return { current: null, detached: true };
  return { current: name, detached: false };
}

export async function getStatus(cwd: string): Promise<GitStatus | { error: string }> {
  const res = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!res.ok) return { error: res.error };
  const entries: GitStatusEntry[] = [];
  const untracked: string[] = [];
  const tokens = res.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 3) continue;
    const index = token[0];
    const worktree = token[1];
    const path = token.slice(3);
    if (index === '?' && worktree === '?') { untracked.push(path); continue; }
    const entry: GitStatusEntry = { path, index, worktree };
    // Rename/copy records carry a SECOND null-terminated path — the source
    // ("R  <new>\0<old>\0"). Consume it (as parseNameStatusZ does) and keep it
    // on the entry, or the old path is parsed as another status record whose
    // status letters come from the filename.
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      const oldPath = tokens[i + 1];
      if (oldPath !== undefined) { entry.oldPath = oldPath; i += 1; }
    }
    entries.push(entry);
  }
  return {
    staged: entries.filter(e => e.index !== ' ' && e.index !== '?'),
    unstaged: entries.filter(e => e.worktree !== ' ' && e.worktree !== '?'),
    untracked
  };
}

export async function getLog(cwd: string, n: number): Promise<GitCommit[] | { error: string }> {
  const sep = '\x1e';   // record separator
  const fsep = '\x1f';  // field separator
  const fmt = ['%H', '%P', '%s', '%an', '%at', '%D'].join(fsep) + sep;
  const res = await runGit(cwd, ['log', '--all', '--no-show-signature', `--max-count=${n}`, `--pretty=format:${fmt}`]);
  if (!res.ok) return { error: res.error };
  const out: GitCommit[] = [];
  for (const rec of res.stdout.split(sep)) {
    if (!rec.trim()) continue;
    const [sha, parents, subject, author, atime, refs] = rec.split(fsep);
    if (!sha) continue;
    out.push({
      sha,
      shortSha: sha.slice(0, 7),
      parents: parents.split(' ').filter(Boolean),
      subject: subject ?? '',
      author: author ?? '',
      time: parseInt(atime, 10) || 0,
      refs: (refs ?? '').split(', ').map(s => s.trim()).filter(Boolean)
    });
  }
  return out;
}

export async function getBranches(cwd: string): Promise<{
  local: string[]; remote: string[]; current: string | null;
} | { error: string }> {
  const res = await runGit(cwd, ['branch', '-a', '--format=%(HEAD)\x1f%(refname:short)']);
  if (!res.ok) return { error: res.error };
  let current: string | null = null;
  const local: string[] = [];
  const remote: string[] = [];
  for (const line of res.stdout.split('\n')) {
    if (!line) continue;
    const [head, name] = line.split('\x1f');
    if (!name) continue;
    if (head.trim() === '*') current = name;
    if (name.startsWith('remotes/')) remote.push(name.replace(/^remotes\//, ''));
    else local.push(name);
  }
  return { local, remote, current };
}

export async function getAheadBehind(cwd: string): Promise<GitAheadBehind | { error: string }> {
  const up = await runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!up.ok) return { ahead: 0, behind: 0, upstream: null };
  const upstream = up.stdout.trim();
  const ab = await runGit(cwd, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
  if (!ab.ok) return { error: ab.error };
  const [ahead, behind] = ab.stdout.trim().split('\t').map(n => parseInt(n, 10) || 0);
  return { ahead, behind, upstream };
}

/** Best-effort detect: is `cwd` actually a git repo? */
export async function isRepo(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2 MB — keep the diff view responsive

/** A file's two sides for a working-tree-vs-HEAD diff. `head` is the committed
 *  version ('' for a new/untracked file); `working` is the on-disk version ('' for
 *  a file deleted from the working tree). The renderer feeds these straight into
 *  Monaco's DiffEditor (original = head, modified = working). */
export interface GitDiff {
  ok: true;
  path: string;            // resolved absolute path (display only)
  relPath: string;
  head: string;
  working: string;
  headExists: boolean;     // file is tracked at HEAD
  workingExists: boolean;  // file is present in the working tree
  isBinary: boolean;       // either side is binary → not text-diffable
}

/**
 * Diff a single file: its committed (HEAD) content vs its current working-tree
 * content. `relPath` MUST be repo-root-relative and is path-validated against
 * `cwd` with the shared fs guard (no escaping the workspace). All git/fs access
 * stays in the main process — the renderer only ever receives the two text sides.
 */
export async function getDiff(
  cwd: string, relPath: string
): Promise<GitDiff | { ok: false; error: string }> {
  const abs = await safeResolve(cwd, relPath);
  if (!abs) return { ok: false, error: 'path escapes repository root' };

  // HEAD side: `git show HEAD:<path>` — errors (untracked / new file) → no head version.
  let head = '';
  let headExists = false;
  const show = await runGit(cwd, ['show', '--no-ext-diff', '--no-textconv', `HEAD:${relPath}`]);
  if (show.ok) { head = show.stdout; headExists = true; }

  // Working side: read the on-disk file through the same guarded open as the file
  // IPC, so the final component is re-checked by the kernel at open time rather
  // than trusted from the `safeResolve` above. ENOENT (or a refused open) →
  // nothing diffable in the working tree.
  let working = '';
  let workingExists = false;
  let workingBinary = false;
  let fh;
  try {
    fh = await openForRead(abs);
    // Stat THROUGH the handle: it describes what is actually open, where a second
    // `stat` on the path would resolve it again. A directory has no diffable
    // content, and a FIFO would park the read — and the IPC call behind it —
    // forever.
    const s = await fh.stat();
    if (!s.isFile()) throw new Error('not a regular file');
    if (s.size > MAX_DIFF_BYTES) {
      return { ok: false, error: `file too large to diff (${(s.size / 1048576).toFixed(1)} MB)` };
    }
    const buf = await fh.readFile();
    workingExists = true;
    if (buf.includes(0)) workingBinary = true;
    else working = buf.toString('utf8');
  } catch {
    workingExists = false;
  } finally {
    await fh?.close().catch(() => {});
  }

  const isBinary = workingBinary || head.includes('\0');
  return {
    ok: true,
    path: abs,
    relPath,
    head: isBinary ? '' : head,
    working: isBinary ? '' : working,
    headExists,
    workingExists,
    isBinary
  };
}

/** The MAIN working tree of the repository `cwd` belongs to.
 *
 *  For a normal checkout that's just the repo root. For a linked worktree it is
 *  the original repo, NOT the worktree directory — an isolated agent's cwd is
 *  `<harnessHome>/worktrees/<agent-id>`, whose basename is the agent id and says
 *  nothing about which project it's working on. `--git-common-dir` resolves to
 *  the shared `.git` of the main checkout from anywhere in the worktree family.
 *  Returns null when `cwd` isn't a git repo (or git is unavailable). */
export async function mainRepoRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!res.ok) return null;
  const gitDir = res.stdout.trim();
  if (!gitDir) return null;
  // `<repo>/.git` → `<repo>`. A bare repo has no working tree to name, so its
  // own path is the best answer we have.
  const stripped = gitDir.replace(/[\\/]\.git[\\/]?$/, '');
  return stripped || gitDir;
}

/** Derive a safe `agent/<id>` branch name from a worktree path's basename. */
function agentBranchFor(wtPath: string): string {
  const base = wtPath.split(/[\\/]/).filter(Boolean).pop() ?? 'agent';
  const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'agent';
  return `agent/${slug}`;
}

/** Provision an isolated git worktree for an agent at `wtPath`, on a branch of its own cut from `baseBranch`:
 *  `agent/<folder>`, or the next free `agent/<folder>-2`, … when an earlier run left that branch (its commits stay).
 *  The base branch itself is never checked out for an agent. */
export async function addWorktree(
  cwd: string, wtPath: string, baseBranch: string
): Promise<{ ok: boolean; error?: string }> {
  const branch = agentBranchFor(wtPath);
  for (let n = 1; n <= 50; n++) {
    const name = n === 1 ? branch : `${branch}-${n}`;
    if ((await runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).ok) continue;
    const res = await runGit(cwd, ['worktree', 'add', wtPath, '-b', name, baseBranch], 60_000);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }
  return { ok: false, error: `there are too many earlier branches named ${branch}` };
}

/** Remove a worktree's folder (its branch and commits stay). With `force`, uncommitted work in it is lost, so only a
 *  deliberate deletion forces; without it git refuses a folder with changed or new files. Failures are returned. */
export async function removeWorktree(
  cwd: string, wtPath: string, force = true
): Promise<{ ok: boolean; error?: string }> {
  // given time: stopping git half way would leave a half-deleted folder
  const res = await runGit(cwd, ['worktree', 'remove', ...(force ? ['--force'] : []), wtPath], 300_000);
  if (res.ok) return { ok: true };
  return { ok: false, error: res.error };
}

/** What a worktree holds that deleting its folder would lose, or put out of reach. */
export interface WorktreeContents {
  branch: string | null;   // null: no branch checked out
  changed: string[];       // tracked files changed, staged or in conflict
  untracked: string[];
  ignored: string[];       // files git ignores count too: nothing else holds them
  nested: string[];        // repositories, worktrees and submodules inside: their own changes are not looked into
  operation: string | null; // a merge, rebase, cherry-pick, revert or bisect that is not finished
  loneCommits: number;     // commits no branch, tag or remote points to: only this folder keeps them
  unmerged: number | null; // commits not in the base branch (only asked with a base)
  unknown: string | null;  // a question git could not answer; the worktree then counts as holding work
}

/** Anything in it that exists nowhere else. */
export function holdsWork(c: WorktreeContents): boolean {
  return !!c.unknown || !!c.operation || c.loneCommits > 0 || c.changed.length + c.untracked.length + c.ignored.length + c.nested.length > 0;
}

const OPERATIONS: [string, string][] = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect']];
const MOST_ENTRIES = 200_000;

/** The app's own dependency link in a worktree (worktreeDeps.ts) is not the agent's work. */
function isDependencyLink(wtPath: string, origin: string | undefined, entry: string): boolean {
  if (!origin || entry !== 'node_modules') return false;
  try {
    const link = join(wtPath, entry);
    return lstatSync(link).isSymbolicLink() && realpathSync(link) === realpathSync(join(origin, 'node_modules'));
  } catch { return false; }
}

/** Folders below `wtPath` that are repositories or worktrees of their own. Links are not followed, and installed
 *  packages are not searched (an installed package folder is reported as ignored or new files anyway). */
async function repositoriesInside(wtPath: string): Promise<{ found: string[]; complete: boolean }> {
  const found: string[] = [];
  const queue = [''];
  let seen = 0;
  while (queue.length) {
    const folder = queue.shift() as string;
    const entries = await readdir(join(wtPath, folder), { withFileTypes: true });
    if (folder && entries.some((e) => e.name === '.git')) { found.push(folder); continue; }
    for (const e of entries) {
      if (++seen > MOST_ENTRIES) return { found, complete: false };
      if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') queue.push(folder ? `${folder}/${e.name}` : e.name);
    }
  }
  return { found, complete: true };
}

/** Whether a folder holds anything but empty folders. Claude Code, for one, leaves an empty folder of its own in the
 *  folder it works in, which git lists as ignored; it holds no work. */
async function holdsFiles(folder: string): Promise<boolean> {
  const queue = [folder];
  let seen = 0;
  while (queue.length) {
    const here = queue.shift() as string;
    for (const e of await readdir(here, { withFileTypes: true })) {
      if (!e.isDirectory() || ++seen > MOST_ENTRIES) return true;
      queue.push(join(here, e.name));
    }
  }
  return false;
}

export async function inspectWorktree(wtPath: string, options: { base?: string; origin?: string } = {}): Promise<WorktreeContents> {
  const c: WorktreeContents = { branch: null, changed: [], untracked: [], ignored: [], nested: [], operation: null, loneCommits: 0, unmerged: null, unknown: null };
  const unknown = (what: string): void => { c.unknown ??= what; };
  const branch = await runGit(wtPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch.ok) c.branch = branch.stdout.trim() || null;

  const status = await runGit(wtPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], 60_000);
  if (!status.ok) unknown('its changes could not be read');
  else {
    const parts = status.stdout.split('\0');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].length < 4) continue;
      const code = parts[i].slice(0, 2);
      const folder = parts[i].endsWith('/');
      const entry = parts[i].slice(3).replace(/\/$/, '');
      if (code[0] === 'R' || code[0] === 'C') i++; // the next part is the name it came from
      if ((code === '??' || code === '!!') && isDependencyLink(wtPath, options.origin, entry)) continue;
      if ((code === '??' || code === '!!') && folder && !(await holdsFiles(join(wtPath, entry)).catch(() => true))) continue;
      (code === '??' ? c.untracked : code === '!!' ? c.ignored : c.changed).push(entry);
    }
  }

  const gitDir = await runGit(wtPath, ['rev-parse', '--path-format=absolute', '--git-dir']);
  if (!gitDir.ok) unknown('its git data could not be found');
  else c.operation = OPERATIONS.find(([marker]) => existsSync(join(gitDir.stdout.trim(), marker)))?.[1] ?? null;

  const lone = await runGit(wtPath, ['rev-list', '--count', 'HEAD', '--not', '--branches', '--tags', '--remotes']);
  if (lone.ok) c.loneCommits = Number.parseInt(lone.stdout.trim(), 10) || 0;
  else unknown('its commits could not be read');

  const staged = await runGit(wtPath, ['ls-files', '--stage', '-z']);
  if (!staged.ok) unknown('its files could not be listed');
  const submodules = staged.ok ? staged.stdout.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1)) : [];
  try {
    const inside = await repositoriesInside(wtPath);
    c.nested = [...new Set([...submodules, ...inside.found])].sort();
    if (!inside.complete) unknown('it has too many files to look through');
  } catch { unknown('its folders could not be read'); }

  if (options.base) {
    const ahead = await runGit(wtPath, ['rev-list', '--count', `${options.base}..HEAD`]);
    if (ahead.ok) c.unmerged = Number.parseInt(ahead.stdout.trim(), 10) || 0;
    else unknown(`it could not be compared with ${options.base}`);
  }
  return c;
}

function contentsDetail(c: WorktreeContents): string {
  const parts = [
    c.changed.length ? `${c.changed.length} changed` : '', c.untracked.length ? `${c.untracked.length} new` : '',
    c.ignored.length ? `${c.ignored.length} ignored` : '', c.nested.length ? 'holds sub-repositories' : '',
    c.operation ? `a ${c.operation} in progress` : '', c.loneCommits ? `${c.loneCommits} commit(s) on no branch` : '', c.unknown ?? ''
  ].filter(Boolean);
  return `dirty=${holdsWork(c)}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

/** Does this worktree hold work? `keep` is true when it holds anything that exists nowhere else (changed, new or
 *  ignored files, repositories inside, an unfinished git operation, commits on no branch) OR its branch has commits the
 *  base branch doesn't (un-integrated / would-be-PR commits). Ephemeral workers never push, so "commits ahead of base"
 *  is the local proxy for "un-pushed / open PR" work. Fails SAFE: an unanswered git query counts as work. */
export async function worktreeHasUnintegratedWork(
  wtPath: string, baseBranch: string, origin?: string
): Promise<{ keep: boolean; detail: string; branch: string; dirty: boolean; ahead: number }> {
  const c = await inspectWorktree(wtPath, { base: baseBranch, origin });
  const dirty = holdsWork(c);
  const keep = dirty || c.unmerged === null || c.unmerged > 0;
  const detail = `${contentsDetail(c)}, commitsAheadOf(${baseBranch})=${c.unmerged ?? 'unknown'}`;
  return { keep, detail, branch: c.branch ?? '(detached)', dirty, ahead: c.unmerged ?? 0 };
}

/** May the clean-up remove this finished worker's worktree? Only when it holds nothing at all (see
 *  {@link inspectWorktree}) AND its content is already in `baseBranch`: no commit ahead of it, or a tree identical to
 *  it (a squash merge leaves the original commits unreachable). The branch itself is never deleted. Fails SAFE in every
 *  other case. */
export async function worktreeIsGcSafe(
  wtPath: string, baseBranch: string
): Promise<{ gc: boolean; detail: string }> {
  const c = await inspectWorktree(wtPath, { base: baseBranch });
  if (holdsWork(c)) return { gc: false, detail: contentsDetail(c) };
  if (c.unmerged === 0) return { gc: true, detail: `holds nothing + 0 commits ahead of ${baseBranch}` };
  // `git diff --quiet <base> HEAD` → exit 0 (ok) means NO differences.
  const diff = await runGit(wtPath, ['diff', '--no-ext-diff', '--quiet', baseBranch, 'HEAD']);
  if (diff.ok) return { gc: true, detail: `holds nothing + tree identical to ${baseBranch} (integrated/squashed)` };
  return { gc: false, detail: `its content is not yet in ${baseBranch}` };
}

// ─── v0.3.4: history / compare / checkout plumbing (git visualization) ───────

/** Renderer-supplied revs/refs are untrusted strings. Allow the conservative
 *  charset git refs actually use, refuse leading '-' (option injection), and
 *  always pass '--' before any path arguments at call sites. */
export function isSafeRev(rev: string): boolean {
  return rev.length > 0 && rev.length <= 256 && !rev.startsWith('-') && /^[0-9A-Za-z._/^~@{}-]+$/.test(rev);
}

/** Full-history DAG page for the commit graph. Same record shape as getLog but
 *  topologically ordered (the graph layout assumes it) and pageable. Run this
 *  against mainRepoRoot(cwd) so every agent worktree branch appears. */
export async function getLogGraph(cwd: string, n: number, skip = 0): Promise<GitCommit[] | { error: string }> {
  const sep = '\x1e';
  const fsep = '\x1f';
  const fmt = ['%H', '%P', '%s', '%an', '%at', '%D'].join(fsep) + sep;
  const res = await runGit(cwd, [
    'log', '--all', '--topo-order', '--no-show-signature', `--max-count=${n}`, ...(skip > 0 ? [`--skip=${skip}`] : []),
    `--pretty=format:${fmt}`
  ], 15000);
  if (!res.ok) return { error: res.error };
  const out: GitCommit[] = [];
  for (const rec of res.stdout.split(sep)) {
    if (!rec.trim()) continue;
    const [sha, parents, subject, author, atime, refs] = rec.split(fsep);
    if (!sha) continue;
    out.push({
      sha: sha.trim(),
      shortSha: sha.trim().slice(0, 7),
      parents: (parents ?? '').split(' ').filter(Boolean),
      subject: subject ?? '',
      author: author ?? '',
      time: parseInt(atime, 10) || 0,
      refs: (refs ?? '').split(', ').map(s => s.trim()).filter(Boolean)
    });
  }
  return out;
}

export interface GitCommitFile {
  path: string;
  status: string;      // A/M/D/R/C/T…
  oldPath?: string;    // for renames/copies
}

/** Parse `-z --name-status` output shared by diff-tree and diff. Records are
 *  STATUS\0path\0 — with renames/copies STATUS<score>\0old\0new\0. */
function parseNameStatusZ(stdout: string): GitCommitFile[] {
  const tokens = stdout.split('\0').filter((t) => t.length > 0);
  const files: GitCommitFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!/^[A-Z]/.test(status)) continue; // skip stray commit ids
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i + 1];
      const path = tokens[i + 2];
      i += 2;
      if (path) files.push({ path, status: kind, oldPath });
    } else {
      const path = tokens[i + 1];
      i += 1;
      if (path) files.push({ path, status: kind });
    }
  }
  return files;
}

/** Files touched by one commit (rename-aware). */
export async function getCommitFiles(cwd: string, sha: string): Promise<GitCommitFile[] | { error: string }> {
  if (!isSafeRev(sha)) return { error: 'invalid revision' };
  const res = await runGit(cwd, ['diff-tree', '--no-ext-diff', '--no-textconv', '--no-commit-id', '-r', '--root', '-z', '-M', '--name-status', sha, '--']);
  if (!res.ok) return { error: res.error };
  return parseNameStatusZ(res.stdout);
}

const MAX_SHOW_BYTES = 2 * 1024 * 1024; // match getDiff's cap

/** One side of a rev-pinned diff: the file's content at `rev` ('' + exists:false
 *  when the path doesn't exist there — e.g. an added file's parent side). */
export async function getFileAtRev(cwd: string, rev: string, relPath: string): Promise<
  { ok: true; exists: boolean; isBinary: boolean; content: string } | { ok: false; error: string }
> {
  if (!isSafeRev(rev)) return { ok: false, error: 'invalid revision' };
  if (!(await safeResolve(cwd, relPath))) return { ok: false, error: 'path escapes repository root' };
  const size = await runGit(cwd, ['cat-file', '-s', `${rev}:${relPath}`]);
  if (!size.ok) return { ok: true, exists: false, isBinary: false, content: '' };
  if ((parseInt(size.stdout.trim(), 10) || 0) > MAX_SHOW_BYTES) {
    return { ok: false, error: 'file too large to diff (>2 MB)' };
  }
  const res = await runGit(cwd, ['show', '--no-ext-diff', '--no-textconv', `${rev}:${relPath}`]);
  if (!res.ok) return { ok: true, exists: false, isBinary: false, content: '' };
  if (res.stdout.includes('\0')) return { ok: true, exists: true, isBinary: true, content: '' };
  return { ok: true, exists: true, isBinary: false, content: res.stdout };
}

export interface GitCompare {
  ahead: number;        // commits in head, not base
  behind: number;       // commits in base, not head
  mergeBase: string | null;
  files: GitCommitFile[];
}

/** Compare two refs. mode 'three' (default, PR-style): what head adds since the
 *  merge base. mode 'two': the literal state difference base→head. */
export async function compareRefs(cwd: string, base: string, head: string, mode: 'two' | 'three'): Promise<GitCompare | { error: string }> {
  if (!isSafeRev(base) || !isSafeRev(head)) return { error: 'invalid revision' };
  const counts = await runGit(cwd, ['rev-list', '--left-right', '--count', `${base}...${head}`]);
  if (!counts.ok) return { error: counts.error };
  const [behind, ahead] = counts.stdout.trim().split('\t').map((x) => parseInt(x, 10) || 0);
  const mb = await runGit(cwd, ['merge-base', base, head]);
  const mergeBase = mb.ok ? mb.stdout.trim() : null;
  const diffArgs = mode === 'three'
    ? ['diff', '--no-ext-diff', '--no-textconv', '-z', '-M', '--name-status', `${base}...${head}`, '--']
    : ['diff', '--no-ext-diff', '--no-textconv', '-z', '-M', '--name-status', base, head, '--'];
  const res = await runGit(cwd, diffArgs, 15000);
  if (!res.ok) return { error: res.error };
  return { ahead, behind, mergeBase, files: parseNameStatusZ(res.stdout) };
}

export interface GitWorktreeInfo { path: string; head: string; branch: string | null }

export async function listWorktrees(cwd: string): Promise<GitWorktreeInfo[] | { error: string }> {
  const res = await runGit(cwd, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return { error: res.error };
  const out: GitWorktreeInfo[] = [];
  let cur: Partial<GitWorktreeInfo> = {};
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) { if (cur.path) out.push(cur as GitWorktreeInfo); cur = { path: line.slice(9), head: '', branch: null }; }
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  if (cur.path) out.push(cur as GitWorktreeInfo);
  return out;
}

/** Guarded checkout (v0.3.4). FAIL-SAFE philosophy like worktreeHasUnintegratedWork:
 *  any doubt → refuse. Guards here cover the repo itself; the IPC layer adds the
 *  "no agent actively working in this tree" guard (it owns the pty registry). */
export async function checkoutRef(cwd: string, ref: string, detach: boolean): Promise<{ ok: true; detached: boolean } | { ok: false; error: string }> {
  if (!isSafeRev(ref)) return { ok: false, error: 'invalid revision' };
  const st = await getStatus(cwd);
  if ('error' in st) return { ok: false, error: `could not verify a clean tree: ${st.error}` };
  const dirty = st.staged.length + st.unstaged.length;
  if (dirty > 0) {
    return { ok: false, error: `working tree has ${dirty} uncommitted change${dirty === 1 ? '' : 's'} — commit or stash first` };
  }
  const res = await runGit(cwd, detach ? ['switch', '--detach', ref] : ['switch', ref], 15000);
  if (!res.ok) {
    // A branch held by another worktree: name the holder instead of raw stderr.
    if (/already checked out|already used by worktree/i.test(res.error)) {
      const wts = await listWorktrees(cwd);
      const holder = Array.isArray(wts) ? wts.find((w) => w.branch === ref.replace(/^refs\/heads\//, '')) : undefined;
      return { ok: false, error: holder ? `'${ref}' is checked out in another worktree: ${holder.path}` : res.error };
    }
    return { ok: false, error: res.error };
  }
  return { ok: true, detached: detach };
}
