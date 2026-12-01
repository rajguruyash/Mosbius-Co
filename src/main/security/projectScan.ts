/**
 * Everything under some folders that can make a program run when the person works there: git hooks, git settings that
 * name programs, tool settings, and links or pointers that lead git or a tool to such things. Nothing is changed here,
 * no link leading somewhere the agent cannot write is followed, and git reads each settings file by itself (without
 * following includes) inside the app's git sandbox.
 *
 * A link or pointer into a folder this look also covers is only a way to its target, which is examined like the rest.
 * One that leads somewhere the agent can write but nothing watches (a temporary folder, a package folder) counts in
 * itself, since what it leads to can be changed unseen. So does a link into a git folder, which is otherwise read only
 * the way git reads it, and a `commondir` that leads anywhere but a worktree's own repository.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, statSync, type Dirent, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { isWithin, real, skipsFolder } from './filePolicy';
import { GIT_HOOKS, TOOL_FOLDERS, gitSettingRunsProgram, toolFilePrograms, type ToolFolder } from './projectPrograms';
import { ownRepositoryGit } from './safeGit';

export interface ScanFolders {
  /** Folders to look through. */
  roots: string[];
  /** Never looked at: the app's own files, which no agent can change. */
  ignore: string[];
  /** Everywhere the agent may write, temporary folders included: where a link or pointer may lead it. */
  writable: string[];
}

export type ItemKind = 'hook' | 'git-setting' | 'git-link' | 'tool-settings';

export interface Item {
  kind: ItemKind;
  /** The file or link concerned, its folder resolved. */
  path: string;
  /** The hook's name, the setting's name, or the file as shown. */
  name: string;
  /** A git setting's value; for tool settings, what in them runs programs. */
  value?: string;
  /** The folder it belongs to (git folder, settings folder, containing folder) as device:inode, and its place in it. */
  owner: string;
  within: string;
  /** Identifies what it runs: the content, or the part of a settings file that matters. */
  hash: string;
  /** Whether it can make a program run as it is. */
  runs: boolean;
  /** Found only through these links or settings (their keys): handled by them when they are all themselves new. */
  vias?: string[];
}

/** A checkout (`at`) of a repository, by the folder that holds its `.git` (`of`): that folder itself, or a linked worktree. */
export interface Checkout { at: string; of: string }

export interface Look { items: Item[]; truncated: boolean; checkouts: Checkout[] }

export interface ScanOptions {
  /** Files the app itself puts in agents' folders. */
  trusted?: (content: Buffer) => boolean;
  /** Settings files already read, by path: re-read only when the file has changed. */
  cache?: Map<string, { stamp: string; entries: Array<[string, string | null]> | null }>;
  limits?: { folders: number; depth: number };
  /** The hooks folder the person's own global git settings name: a relative one applies inside every repository. */
  hooksPath?: string | null;
}

const LIMITS = { folders: 60_000, depth: 32 };
/** What the guard adds to the name of what it sets aside. */
export const SET_ASIDE = '.mosbius-set-aside';
/** A file under such a name is one that was set aside: no tool loads it by that name. (A link so named still leads
 *  somewhere, so links are examined whatever they are called; the guard leaves none behind.) */
const setAsideCopy = (name: string): boolean => /\.mosbius-set-aside(-[0-9a-f]+)?$/i.test(name);
/** The name of the item for a settings file git cannot read: it names no program that can be checked. */
export const UNREADABLE = 'unreadable settings';
const READ_LIMIT = 4 * 1024 * 1024;

const foldCase = process.platform === 'darwin' || process.platform === 'win32';
export const fold = (s: string): string => (foldCase ? s.normalize('NFC').toLowerCase() : s);
export const hashOf = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
/** What an item is, wherever it is found again. */
export const itemKey = (i: Pick<Item, 'kind' | 'path' | 'name' | 'hash'>): string => `${i.kind}\n${fold(i.path)}${i.kind === 'git-setting' ? `\n${i.name}\n${i.hash}` : ''}`;

const tryReal = (p: string): string | null => { try { return real(p); } catch { return null; } };
const tryLstat = (p: string): Stats | null => { try { return lstatSync(p); } catch { return null; } };
const tryStat = (p: string): Stats | null => { try { return statSync(p); } catch { return null; } };
const tryLink = (p: string): string => { try { return readlinkSync(p); } catch { return ''; } };
const entriesOf = (dir: string): Dirent[] => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const find = (entries: Dirent[], name: string): Dirent | undefined => entries.find((e) => fold(e.name) === name);
const executable = (s: Stats): boolean => process.platform === 'win32' || (s.mode & 0o111) !== 0;
const withinGitFolder = (p: string): boolean => fold(p).split(sep).includes('.git');
/** The folder a worktree's git folder belongs to, as its `gitdir` file says; null when it does not. */
function worktreeOf(folder: string): string | null {
  const text = readFileBytes(join(folder, 'gitdir'), 4096)?.data.toString('utf8').trim();
  return text ? tryReal(dirname(resolve(folder, text))) : null;
}

/** A regular file's content (not through a link, and never waiting on a pipe), or null. `whole` is false when cut. */
export function readFileBytes(path: string, limit = READ_LIMIT): { data: Buffer; whole: boolean } | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const data = Buffer.alloc(Math.min(stat.size, limit));
    let at = 0;
    while (at < data.length) { const n = readSync(fd, data, at, data.length - at, at); if (!n) break; at += n; }
    return { data: data.subarray(0, at), whole: stat.size <= limit };
  } catch { return null; }
  finally { if (fd !== null) closeSync(fd); }
}

/** One settings file as git reads it: [name, value] pairs, a value of null being a switch; null when git cannot. */
export function readGitSettings(file: string): Promise<Array<[string, string | null]> | null> {
  return new Promise((done) => {
    const run = ownRepositoryGit(['config', '--file', file, '--list', '-z']);
    // from the filesystem root, where no agent can write: git then takes no other repository's settings into account
    const child = spawn(run.file, run.args, { cwd: parse(file).root, env: run.env, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stdout?.on('data', (d: Buffer) => { chunks.push(d); });
    child.on('error', () => { clearTimeout(timer); done(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return done(null);
      done(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean).map((entry) => {
        const at = entry.indexOf('\n');
        return at < 0 ? [entry, null] : [entry.slice(0, at), entry.slice(at + 1)];
      }));
    });
  });
}

interface Place { dir: string; depth: number; tool?: ToolFolder; root?: string }

class Walk {
  readonly items: Item[] = [];
  readonly checkouts: Checkout[] = [];
  truncated = false;
  private readonly walked = new Set<string>();
  private readonly gits = new Set<string>();
  private readonly held = new Map<string, Item>();

  constructor(
    private readonly roots: string[],
    private readonly ignore: string[],
    private readonly writable: string[],
    private readonly o: ScanOptions,
    /** A look inside a link's target only: links found there are not looked into again. */
    private readonly nested = false
  ) {}

  private ignored(p: string): boolean { return this.ignore.some((i) => isWithin(p, i)); }
  private writableAt(p: string): boolean { return this.writable.some((w) => isWithin(p, w)); }
  /** Whether this look reaches `p` by itself. */
  private covered(p: string): boolean {
    return !this.ignored(p) && this.roots.some((root) => isWithin(p, root) && !p.slice(root.length).split(sep).filter(Boolean).some((name, i, parts) => skipsFolder(join(root, ...parts.slice(0, i + 1)), name)));
  }
  private ownerOf(dir: string): string { const s = tryLstat(dir); return s ? `${s.dev}:${s.ino}` : fold(dir); }
  /** Each thing once. Found directly, it stands for itself; found only through links or settings, it knows them all, so
   *  that one new way to it never hides what is also reached another way. */
  private add(item: Item): Item {
    const key = itemKey(item);
    const held = this.held.get(key);
    if (!held) { this.held.set(key, item); this.items.push(item); return item; }
    if (held.vias) {
      if (item.vias) held.vias = [...new Set([...held.vias, ...item.vias])];
      else { Object.assign(held, item); delete held.vias; }
    }
    return held;
  }

  async run(): Promise<Look> {
    const limits = this.o.limits ?? LIMITS;
    const queue: Place[] = this.roots.map((dir) => ({ dir, depth: 0 }));
    for (let at = 0; at < queue.length; at++) {
      if (at >= limits.folders) { this.truncated = true; break; }
      // a large tree must not hold up the app
      if (at % 200 === 199) await new Promise<void>((r) => setImmediate(r));
      const { dir, depth, tool, root } = queue[at];
      if (this.walked.has(fold(dir)) || this.ignored(dir)) continue;
      this.walked.add(fold(dir));
      const entries = entriesOf(dir);
      // a bare repository, or a folder git takes for one because it names another repository: its own git folder
      const folder = (name: string): boolean => { const e = find(entries, name); return !!e && !!tryStat(join(dir, e.name))?.isDirectory(); };
      const head = find(entries, 'head');
      if (fold(basename(dir)) !== '.git' && head && !head.isDirectory() && ((folder('objects') && folder('refs')) || find(entries, 'commondir'))) {
        await this.git(dir, dir);
        continue;
      }
      for (const e of entries) {
        const path = join(dir, e.name);
        const name = fold(e.name);
        if (this.ignored(path)) continue;
        if (name === '.git') { if (e.isDirectory()) { this.checkouts.push({ at: dir, of: dir }); await this.git(path, dir); } else await this.pointer(path, dir); continue; }
        if (e.isSymbolicLink()) { await this.link(path, name, tool, root); continue; }
        if (e.isDirectory()) {
          if (TOOL_FOLDERS.has(name)) queue.push({ dir: path, depth: depth + 1, tool: name as ToolFolder, root: path });
          else if (!skipsFolder(path, e.name)) {
            if (depth >= limits.depth) this.truncated = true;
            else queue.push({ dir: path, depth: depth + 1, tool, root });
          }
          continue;
        }
        if (!e.isFile() || setAsideCopy(name)) continue;
        if (name === '.mcp.json') this.toolFile(path, '.mcp.json', '.mcp.json', dir);
        else if (tool && root) this.toolFile(path, tool, relative(root, path), root);
      }
    }
    return { items: this.items, truncated: this.truncated, checkouts: this.checkouts };
  }

  /** What git reads in a settings file; null when it cannot. */
  private async settings(file: string, s: Stats): Promise<Array<[string, string | null]> | null> {
    const stamp = `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    const known = this.o.cache?.get(file);
    if (known && known.stamp === stamp) return known.entries;
    const entries = await readGitSettings(file);
    this.o.cache?.set(file, { stamp, entries });
    return entries;
  }

  /** A hooks folder named by a setting that lives elsewhere, as git reads it from this worktree. */
  private namedHooks(value: string, worktree: string): void {
    const target = tryReal(resolve(worktree, value.startsWith('~/') ? join(homedir(), value.slice(2)) : value));
    if (target && this.covered(target)) this.hooks(target, this.ownerOf(target), '');
  }

  private async git(dir: string, worktree: string): Promise<void> {
    const id = tryReal(dir);
    if (!id || this.gits.has(fold(id)) || this.ignored(id)) return;
    this.gits.add(fold(id));
    const owner = this.ownerOf(dir);
    const entries = entriesOf(dir);
    if (this.o.hooksPath) this.namedHooks(this.o.hooksPath, worktree);
    const hooks = find(entries, 'hooks');
    if (hooks?.isSymbolicLink()) await this.hooksLink(join(dir, hooks.name), owner);
    else if (hooks?.isDirectory()) this.hooks(join(dir, hooks.name), owner, 'hooks/');
    for (const name of ['config', 'config.worktree']) {
      const e = find(entries, name);
      if (!e) continue;
      const file = join(dir, e.name);
      if (e.isSymbolicLink()) await this.settingsLink(file, name, owner, worktree);
      else await this.programSettings(file, owner, name, worktree);
    }
    const common = find(entries, 'commondir');
    if (common) {
      const file = join(dir, common.name);
      const text = common.isSymbolicLink() ? tryLink(file) : readFileBytes(file, 4096)?.data.toString('utf8') ?? '';
      const target = text.trim() ? tryReal(common.isSymbolicLink() ? file : resolve(dir, text.trim())) : null;
      if (target) {
        // a linked worktree takes a relative hooks folder from the shared settings, but finds it in its own files
        const shared = join(target, 'config');
        const stat = tryLstat(shared);
        const named = stat?.isFile() ? (await this.settings(shared, stat))?.find(([key]) => key.toLowerCase() === 'core.hookspath')?.[1] : undefined;
        if (named) this.namedHooks(named, worktree);
        // git writes it only in a worktree's folder, naming the repository that holds the folder: that one way brings
        // nothing of its own (the folder is looked at itself), any other counts
        const holder = fold(basename(dirname(dir))) === 'worktrees' ? tryReal(dirname(dirname(dir))) : null;
        await this.leadsToGit(file, 'commondir', owner, text, target, dirname(target), !holder || fold(holder) !== fold(target));
      }
    }
    const modules = find(entries, 'modules');
    if (modules?.isDirectory()) await this.modules(join(dir, modules.name), 0);
    const trees = find(entries, 'worktrees');
    if (trees?.isDirectory()) {
      for (const tree of entriesOf(join(dir, trees.name))) {
        if (!tree.isDirectory()) continue;
        // each worktree's folder is a git folder of its own, with its own hooks, settings and way to the repository
        const folder = join(dir, trees.name, tree.name);
        await this.git(folder, worktreeOf(folder) ?? worktree);
      }
    }
  }

  /** Submodules' git folders, kept inside the main one. */
  private async modules(dir: string, depth: number): Promise<void> {
    if (depth > 8) { this.truncated = true; return; }
    for (const e of entriesOf(dir)) {
      if (!e.isDirectory()) continue;
      const folder = join(dir, e.name);
      const head = find(entriesOf(folder), 'head');
      if (head && !head.isDirectory()) await this.git(folder, dirname(folder));
      else await this.modules(folder, depth + 1);
    }
  }

  /** The programs a settings file names, and how many. */
  private async programSettings(file: string, owner: string, within: string, worktree: string, via?: string, depth = 0): Promise<number> {
    const stat = tryLstat(file);
    if (!stat?.isFile()) return 0;
    const through = via ? { vias: [via] } : {};
    // that the file is there: one that later stops reading is then a change, not something new
    this.add({ kind: 'git-setting', path: file, name: '', owner, within: `${within}#`, hash: 'file', runs: false, ...through });
    const entries = await this.settings(file, stat);
    if (!entries) {
      this.add({ kind: 'git-setting', path: file, name: UNREADABLE, owner, within: `${within}#?`, hash: hashOf(readFileBytes(file)?.data ?? ''), runs: true, ...through });
      return 1;
    }
    let programs = 0;
    const own = entries.find(([key]) => key.toLowerCase() === 'core.worktree')?.[1];
    const base = own ? tryReal(resolve(dirname(file), own)) ?? worktree : worktree;
    const named = (from: string, value: string): string | null => tryReal(resolve(from, value.startsWith('~/') ? join(homedir(), value.slice(2)) : value));
    for (const [key, value] of entries) {
      if (value === null || !gitSettingRunsProgram(key, value)) continue;
      programs++;
      const item = this.add({ kind: 'git-setting', path: file, name: key, value, owner, within: `${within}#${key}`, hash: hashOf(value), runs: true, ...through });
      if (key.toLowerCase() === 'core.hookspath') {
        // the hooks git will run instead: a program added to that folder later counts on its own
        const target = named(base, value);
        if (target && this.covered(target)) this.hooks(target, this.ownerOf(target), '', itemKey(item));
      } else if (/^include(if\..+)?\.path$/i.test(key) && depth < 4) {
        // git reads this file as part of these settings, so a program added to it later counts on its own
        const target = named(dirname(file), value);
        if (target && this.writableAt(target) && !this.ignored(target)) await this.programSettings(target, this.ownerOf(dirname(target)), basename(target), worktree, itemKey(item), depth + 1);
      }
    }
    return programs;
  }

  /** The hooks in a folder, and how many of them can run. */
  private hooks(dir: string, owner: string, prefix: string, via?: string): number {
    const id = tryReal(dir);
    if (!id || this.ignored(id)) return 0;
    let runnable = 0;
    for (const e of entriesOf(dir)) {
      const hook = process.platform === 'win32' ? fold(e.name).replace(/\.exe$/, '') : fold(e.name);
      if (!GIT_HOOKS.has(hook)) continue;
      const path = join(dir, e.name);
      const base = { kind: 'hook' as const, path, name: hook, owner, within: `${prefix}${hook}`, ...(via ? { vias: [via] } : {}) };
      if (e.isSymbolicLink()) {
        const target = tryReal(path);
        if (!target || !this.writableAt(target)) continue; // the person's own program
        const stat = tryStat(target);
        const content = stat?.isFile() ? readFileBytes(target)?.data ?? Buffer.alloc(0) : Buffer.alloc(0);
        const runs = stat ? stat.isFile() && executable(stat) : !this.covered(target);
        this.add({ ...base, hash: hashOf(`${tryLink(path)}\0${hashOf(content)}`), runs });
        if (runs) runnable++;
      } else if (e.isFile()) {
        const stat = tryLstat(path);
        const read = readFileBytes(path);
        if (!stat) continue;
        const hash = read?.whole ? hashOf(read.data) : hashOf(`${stat.size}:${read ? hashOf(read.data) : ''}`);
        this.add({ ...base, hash, runs: executable(stat) });
        if (executable(stat)) runnable++;
      }
    }
    return runnable;
  }

  private async hooksLink(path: string, owner: string): Promise<void> {
    const target = tryReal(path);
    if (!target || !this.writableAt(target)) return;
    const item: Item = { kind: 'git-link', path, name: 'hooks', owner, within: 'hooks', hash: hashOf(tryLink(path)), runs: true };
    if (this.covered(target)) item.runs = this.hooks(target, this.ownerOf(target), '', itemKey(item)) > 0;
    this.add(item);
  }

  private async settingsLink(path: string, within: string, owner: string, worktree: string): Promise<void> {
    const target = tryReal(path);
    if (!target || !this.writableAt(target)) return;
    const item: Item = { kind: 'git-link', path, name: within, owner, within, hash: hashOf(tryLink(path)), runs: true };
    if (this.covered(target)) item.runs = (await this.programSettings(target, this.ownerOf(dirname(target)), within, worktree, itemKey(item))) > 0;
    this.add(item);
  }

  /** A `.git` file or link, or a git folder's `commondir`: where git then takes hooks and settings from. It counts when
   *  what it leads to is not looked at, unless `counts` says otherwise. */
  private async leadsToGit(path: string, name: string, owner: string, text: string, target: string, worktree: string, counts?: boolean): Promise<void> {
    if (!this.writableAt(target)) return;
    const covered = this.covered(target);
    this.add({ kind: 'git-link', path, name, owner, within: name, hash: hashOf(text), runs: counts ?? !covered });
    if (covered && tryStat(target)?.isDirectory()) await this.git(target, worktree);
  }

  /** A `.git` file or link. A file, also one reached through the link, names the git folder: git takes everything
   *  after "gitdir: " as its path, relative to the folder holding `.git`. */
  private async pointer(path: string, dir: string): Promise<void> {
    const stat = tryLstat(path);
    if (!stat) return;
    const link = stat.isSymbolicLink();
    let target = link ? tryReal(path) : null;
    let text = link ? tryLink(path) : '';
    const file = !link ? path : target && tryStat(target)?.isFile() ? target : null;
    if (file) {
      const content = readFileBytes(file, 4096)?.data.toString('utf8') ?? '';
      const named = content.startsWith('gitdir: ') ? content.slice(8).replace(/[\r\n]+$/, '') : '';
      text = `${text}\0${content}`;
      target = named ? tryReal(resolve(dir, named)) : null;
    }
    if (!target) return;
    await this.leadsToGit(path, '.git', this.ownerOf(dir), text, target, dir);
    // a linked worktree of a repository: `<checkout>/.git/worktrees/<name>`, naming that `.git` as its repository
    const git = dirname(dirname(target));
    if (fold(basename(dirname(target))) !== 'worktrees' || fold(basename(git)) !== '.git') return;
    // its own git folder is looked at also where the repository is not (an agent's worktree of your repository)
    if (!this.covered(target) && this.writableAt(target)) await this.git(target, dir);
    const common = readFileBytes(join(target, 'commondir'), 4096)?.data.toString('utf8').trim();
    if (common && fold(tryReal(resolve(target, common)) ?? '') === fold(git)) this.checkouts.push({ at: dir, of: dirname(git) });
  }

  private toolFile(path: string, tool: ToolFolder | '.mcp.json', rel: string, root: string, via?: string): boolean {
    const read = readFileBytes(path);
    if (!read || this.o.trusted?.(read.data)) return false;
    const shown = rel.split(sep).join('/');
    const found = toolFilePrograms(tool, fold(shown), read.data.toString('utf8'));
    const reasons = found.reasons.length || read.whole ? found.reasons : ['too large to check'];
    this.add({
      kind: 'tool-settings', path, name: tool === '.mcp.json' ? '.mcp.json' : `${fold(basename(root))}/${shown}`, value: reasons.join(', '),
      owner: this.ownerOf(root), within: fold(shown), hash: reasons.length ? hashOf(found.part || read.data) : hashOf(read.data), runs: reasons.length > 0, ...(via ? { vias: [via] } : {})
    });
    return reasons.length > 0;
  }

  /** The files of a settings folder reached through a link. */
  private toolFolder(dir: string, tool: ToolFolder, prefix: string, root: string, via: string, depth = 0): boolean {
    let runs = false;
    if (depth > 6) return runs;
    for (const e of entriesOf(dir)) {
      const path = join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory() && !skipsFolder(path, e.name)) runs = this.toolFolder(path, tool, rel, root, via, depth + 1) || runs;
      else if (e.isFile() && !setAsideCopy(e.name)) runs = this.toolFile(path, fold(e.name) === '.mcp.json' ? '.mcp.json' : tool, rel, root, via) || runs;
    }
    return runs;
  }

  /** A symbolic link with an ordinary or a tool's name. */
  private async link(path: string, name: string, tool: ToolFolder | undefined, root: string | undefined): Promise<void> {
    const target = tryReal(path);
    if (!target || !this.writableAt(target)) return; // where the agent cannot write, what it leads to is the person's
    const stat = tryStat(target);
    const covered = this.covered(target);
    const owner = this.ownerOf(dirname(path));
    const base = { path, owner, within: name, hash: hashOf(tryLink(path)) };
    if (TOOL_FOLDERS.has(name)) {
      const item: Item = { ...base, kind: 'tool-settings', name, runs: true };
      if (covered) item.runs = this.toolFolder(target, name as ToolFolder, '', target, itemKey(item));
      this.add(item);
      return;
    }
    if (name === '.mcp.json' || (tool && root)) {
      const kind = name === '.mcp.json' ? '.mcp.json' : (tool as ToolFolder);
      const rel = name === '.mcp.json' ? '.mcp.json' : relative(root as string, path).split(sep).join('/');
      const shown = name === '.mcp.json' ? '.mcp.json' : `${fold(basename(root as string))}/${rel}`;
      // whether what this name stands for can run programs at all
      const matters = kind === '.mcp.json' || (kind === '.claude' ? /^(settings(\.local)?\.json$|(skills|agents|commands)(\/|$))/i.test(rel) : !/\.md$/i.test(rel));
      const item: Item = { ...base, kind: 'tool-settings', name: shown, runs: matters };
      if (covered) {
        item.runs = stat?.isFile() ? this.toolFile(target, kind, rel, dirname(target), itemKey(item))
          : stat?.isDirectory() && kind !== '.mcp.json' ? this.toolFolder(target, kind, rel, root as string, itemKey(item)) : false;
      }
      this.add(item);
      return;
    }
    // a folder of programs somewhere nothing watches, or inside a git folder, entered as if it were part of the project.
    // A link under a package folder's own name (an agent's worktree links the project's node_modules) is treated like that
    // folder
    if ((!covered || withinGitFolder(target)) && !this.nested && stat?.isDirectory() && !skipsFolder(path)) {
      const inside = new Walk([target], [], this.writable, { ...this.o, limits: { folders: 300, depth: 3 } }, true);
      if ((await inside.run()).items.some((i) => i.runs)) this.add({ ...base, kind: 'git-link', name: basename(path), runs: true });
    }
  }
}

/** Look through the folders once. */
export function scanFolders(folders: ScanFolders, options: ScanOptions = {}): Promise<Look> {
  const all = (list: string[]): string[] => [...new Set(list.map(tryReal).filter((p): p is string => !!p))];
  return new Walk(all(folders.roots), all(folders.ignore), all(folders.writable), options).run();
}
