/**
 * Watches the folders of a Claude Code or Codex agent for programs the person's own git, editor or CLI would run, as a
 * second check behind each CLI's sandbox. A sandbox rules on paths, so it cannot catch everything that appears: a
 * repository an agent lays out without a `.git` folder, for one, runs a program the next time the person works there.
 * So the app detects it. What a linked worktree holds that its repository's own checkout held is not new: git put it
 * there, for an agent or for the person.
 *
 * When a session starts, what could run a program is recorded. After each tool call, at the end of each turn, on a
 * timer and when the session ends, the folders are looked at again. What appeared is made unable to run (a file is
 * renamed, a hook also loses its execute permission, a link is replaced by a note of where it led, a git setting is
 * removed) and the person is told; "keep" puts it back. Something that was there before and changed is reported and
 * left as it is. A session whose processes are still alive after its terminal ended stays watched, and one an earlier
 * run of the app left open is checked at start-up.
 */
import { randomUUID, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import { writeFileAtomic } from '../atomicFile';
import { isWithin, real } from './filePolicy';
import { SET_ASIDE, UNREADABLE, fold, hashOf, itemKey, readFileBytes, readGitSettings, scanFolders, type Checkout, type Item, type ItemKind, type ScanFolders, type ScanOptions } from './projectScan';
import { ownRepositoryGit } from './safeGit';

export interface Finding {
  id: string;
  session: string;
  agentId: string;
  at: number;
  kind: ItemKind;
  /** set-aside: made unable to run. changed: something already there changed, and is left as it is. failed: it could
   *  not be set aside, and can still run. */
  outcome: 'set-aside' | 'changed' | 'failed';
  path: string;
  /** The hook's name, the setting's name, or the file. */
  name: string;
  /** A git setting's values; for tool settings, what in them runs programs. */
  values?: string[];
  /** For a link or a setting: the programs reached through it. */
  behind?: string[];
  error?: string;
}

type Restore =
  | { how: 'rename'; aside: string; mode: number; hash: string }
  | { how: 'link'; aside: string; target: string; folder: boolean; hash: string }
  | { how: 'setting'; file: string; key: string; value: string };

/** `items`: the thing itself, and exactly the programs behind it that were listed with it, which keep accepts. */
interface Entry extends Finding { items: Item[]; restore?: Restore }

interface Session {
  session: string;
  agentId: string;
  folders: ScanFolders;
  baseline: Item[];
  /** The checkouts there at its start: a new worktree of one of their repositories is git's work. */
  checkouts?: Checkout[];
  /** Changes already reported, so they are told once. */
  reported: string[];
  /** When its terminal ended; it is closed once its processes are gone too. */
  endedAt?: number;
  /** A look could not cover everything, and the person was told. */
  truncated?: boolean;
}

export interface GuardOptions {
  /** A folder in the app's own data, which no agent can write: the records and the open sessions. */
  dir: string;
  /** How often open sessions are looked at without a tool call; 0 for never. */
  intervalMs?: number;
  /** The shortest time a session stays watched after its terminal ended. */
  graceMs?: number;
  /** Whether processes of this agent are still running. */
  alive?: (agentId: string) => boolean;
  onFound?: (found: Finding[]) => void;
  onChange?: () => void;
  /** Files the app itself puts in agents' folders. */
  trusted?: (content: Buffer) => boolean;
  /** An agent's folders hold more than one look can cover: said once per session. */
  onTruncated?: (agentId: string) => void;
  limits?: ScanOptions['limits'];
  /** The hooks folder the person's own global git settings name, if any. */
  hooksPath?: () => string | null;
  log?: (line: string) => void;
}

const INTERVAL_MS = 10_000;
const GRACE_MS = 30_000;
const KEPT_ENTRIES = 500;

const identity = (i: Item): string => `${i.kind}\n${fold(i.path)}\n${i.name}\n${i.hash}`;
const sameOwnerKey = (i: Item): string => `${i.kind}\n${i.owner}\n${i.within}`;
const exists = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface Judged { item: Item; verdict: 'new' | 'changed'; behind: Item[] }

/** What differs between the record of a session's start and what is there now, among the things that can run. */
export function compare(baseline: readonly Item[], now: readonly Item[], checkouts: { before: readonly Checkout[]; now: readonly Checkout[] } = { before: [], now: [] }): Judged[] {
  const byPath = new Map<string, Item>();
  const byOwner = new Map<string, Item>();
  const settingsAt = new Map<string, Item[]>();
  const settingsOf = new Map<string, Item[]>();
  const list = (map: Map<string, Item[]>, key: string, item: Item): void => { const l = map.get(key); if (l) l.push(item); else map.set(key, [item]); };
  for (const b of baseline) {
    if (b.kind === 'git-setting') { list(settingsAt, `${fold(b.path)}\n${b.name}`, b); list(settingsOf, sameOwnerKey(b), b); }
    else { byPath.set(itemKey(b), b); byOwner.set(sameOwnerKey(b), b); }
  }
  const current = new Map<string, Set<string>>();
  for (const i of now) {
    if (i.kind !== 'git-setting') continue;
    const key = `${fold(i.path)}\n${i.name}`;
    current.set(key, (current.get(key) ?? new Set<string>()).add(i.hash));
  }

  const judge = (i: Item): 'new' | 'changed' | null => {
    if (i.kind === 'git-setting' && i.name === UNREADABLE) {
      if ((settingsAt.get(`${fold(i.path)}\n${i.name}`) ?? []).some((b) => b.hash === i.hash)) return null;
      // a file that was there and stopped reading is a change; one that appears this way is new
      const was = (settingsAt.get(`${fold(i.path)}\n`) ?? []).some((b) => b.owner === i.owner) || settingsOf.has(sameOwnerKey({ ...i, within: i.within.slice(0, -1) }));
      return was ? 'changed' : 'new';
    }
    if (i.kind === 'git-setting') {
      const at = settingsAt.get(`${fold(i.path)}\n${i.name}`) ?? [];
      const same = at.filter((b) => b.owner === i.owner);
      const was = same.length ? same : settingsOf.get(sameOwnerKey(i)) ?? []; // the folder moved
      if (!was.length) return at.some((b) => b.hash === i.hash) ? null : 'new';
      if (was.some((b) => b.hash === i.hash)) return null;
      // a value beside the earlier one is new; a value in its place is a change
      const still = current.get(`${fold(i.path)}\n${i.name}`);
      return was.some((b) => still?.has(b.hash)) ? 'new' : 'changed';
    }
    const there = byPath.get(itemKey(i));
    const before = there?.owner === i.owner ? there : byOwner.get(sameOwnerKey(i));
    if (before) {
      if (i.kind === 'hook' && !before.runs) return 'new'; // made able to run
      if (before.hash === i.hash) return null;
      // git never rewrites a folder's way to its repository: a changed one is set aside, not only reported
      return i.kind === 'git-link' && i.name === 'commondir' ? 'new' : 'changed';
    }
    // the folder was replaced, holding the same thing
    return there && there.hash === i.hash && (there.runs || i.kind !== 'hook') ? null : 'new';
  };
  /** In a new linked worktree of a repository the session had a checkout of: its way back to the repository, and what a
   *  checkout held at its start, at the same place, the same way. git put these there. */
  const checkedOut = (i: Item): boolean => i.kind !== 'git-setting' && checkouts.now.some((c) => {
    if (c.at === c.of || !isWithin(i.path, c.at)) return false;
    const known = checkouts.before.filter((k) => fold(k.of) === fold(c.of));
    if (i.kind === 'git-link' && i.name === '.git' && fold(i.path) === fold(join(c.at, '.git'))) return known.length > 0;
    return known.some((k) => {
      const was = byPath.get(itemKey({ ...i, path: join(k.at, relative(c.at, i.path)) }));
      return !!was && was.runs && was.name === i.name && was.hash === i.hash;
    });
  });

  const judged: Judged[] = [];
  for (const item of now) {
    if (!item.runs) continue;
    const verdict = judge(item);
    if (verdict && !(verdict === 'new' && checkedOut(item))) judged.push({ item, verdict, behind: [] });
  }
  // what is reached only through new links and settings goes with them: taking the ways away is enough
  const ways = new Map(judged.filter((j) => j.verdict === 'new').map((j) => [itemKey(j.item), j]));
  const behindNewWays = (i: Item): boolean => !!i.vias?.length && i.vias.every((v) => ways.has(v));
  for (const item of now) if (item.runs && behindNewWays(item)) for (const v of item.vias!) ways.get(v)!.behind.push(item);
  return judged.filter((j) => !behindNewWays(j.item));
}

export class ProjectGuard {
  private readonly open = new Map<string, Session>();
  private entries: Entry[] = [];
  private readonly cache: NonNullable<ScanOptions['cache']> = new Map();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly waiting = new Map<string, Promise<Finding[]>>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly o: GuardOptions) {
    this.entries = this.read<{ entries: Entry[] }>('records.json')?.entries ?? [];
    let files: string[] = [];
    try { files = readdirSync(join(o.dir, 'sessions')); } catch { /* none */ }
    for (const file of files) {
      const s = this.read<Session>(join('sessions', file));
      // left by an earlier run of the app: its terminal is gone
      if (s && typeof s.session === 'string' && Array.isArray(s.baseline) && s.folders) this.open.set(s.session, { ...s, endedAt: s.endedAt ?? 0 });
    }
  }

  // — storage —

  private read<T>(name: string): T | null {
    try { return JSON.parse(readFileSync(join(this.o.dir, name), 'utf8')) as T; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.o.log?.(`could not read ${name}: ${message(e)}`); return null; }
  }
  private write(name: string, value: unknown): void {
    const file = join(this.o.dir, name);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 });
  }
  private sessionFile(session: string): string { return join('sessions', `${hashOf(session).slice(0, 32)}.json`); }
  private saveSession(s: Session): void { this.write(this.sessionFile(s.session), s); }
  private drop(session: string): void {
    this.open.delete(session);
    rmSync(join(this.o.dir, this.sessionFile(session)), { force: true });
  }
  private saveEntries(): void {
    this.entries = this.entries.slice(-KEPT_ENTRIES);
    this.write('records.json', { entries: this.entries });
    this.o.onChange?.();
  }

  /** One thing at a time: two looks must not act on the same file. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private schedule(after?: number): void {
    const every = this.o.intervalMs ?? INTERVAL_MS;
    if (this.stopped || this.timer || !every || !this.open.size) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const started = Date.now();
      // a slow look is not repeated so often that it takes more than a tenth of the time
      void this.sweep().catch((e) => this.o.log?.(`look failed: ${message(e)}`)).finally(() => this.schedule((Date.now() - started) * 10));
    }, Math.max(every, after ?? 0));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  // — sessions —

  sessions(): string[] { return [...this.open.keys()]; }
  watching(agentId: string): boolean { return [...this.open.values()].some((s) => s.agentId === agentId); }

  /** Record what the folders hold as an agent's session starts. Whatever its earlier sessions left is checked first. */
  start(session: string, agentId: string, folders: ScanFolders): Promise<{ truncated: boolean }> {
    return this.inTurn(async () => {
      for (const old of [...this.open.values()]) {
        if (old.session !== session && old.agentId !== agentId) continue;
        const replaced = old.session === session || old.folders.roots.every((r) => folders.roots.some((n) => isWithin(r, n)));
        await this.examine(old);
        if (replaced) this.drop(old.session);
      }
      const look = await this.look(folders);
      const record: Session = { session, agentId, folders, baseline: look.items, checkouts: look.checkouts, reported: [] };
      this.open.set(session, record);
      this.covers(record, look);
      this.saveSession(record);
      this.stopped = false;
      this.schedule();
      return { truncated: look.truncated };
    });
  }

  /**
   * The app is about to make a copy of a repository (an agent's worktree). Nothing is looked at meanwhile, and what the
   * copy holds that is the same, at the same place, as in the original is not taken for planted; nor is the copy's own
   * `.git` file, which leads back to the original's repository. Every open session knows the copy as a checkout from then
   * on, so a worktree git adds inside it later is not taken for planted either.
   */
  copying<T extends { ok: boolean }>(original: string, copy: string, make: () => Promise<T>): Promise<T> {
    if (!this.open.size) return make();
    return this.inTurn(async () => {
      const made = await make();
      if (!made.ok) return made;
      try {
        const from = real(topOf(original)), to = real(copy);
        // looked at with everything the watched agents may write, so each link is seen as their looks will see it
        const writable = [...this.open.values()].flatMap((x) => x.folders.writable);
        const of = (root: string): ReturnType<typeof scanFolders> => this.look({ roots: [root], ignore: [], writable: [root, ...writable] });
        const there = new Set((await of(from)).items.filter((i) => i.runs).map((i) => `${i.kind}\n${fold(relative(from, i.path))}\n${i.name}\n${i.hash}`));
        // where the original lies somewhere writable that is not watched, the copy's way back to it looks planted
        const shared = sharedGitFolder(from);
        const wayBack = shared !== null && sharedGitFolder(to) === shared ? fold(join(to, '.git')) : null;
        const copied = await of(to);
        this.accept(copied.items.filter((i) => i.runs && ((i.kind === 'git-link' && fold(i.path) === wayBack) || there.has(`${i.kind}\n${fold(relative(to, i.path))}\n${i.name}\n${i.hash}`))), copied.checkouts);
      } catch (e) { this.o.log?.(`could not compare the new worktree: ${message(e)}`); }
      return made;
    });
  }

  /** Look at an agent's folders now: after a tool call, or at the end of a turn. */
  check(agentId: string): Promise<Finding[]> {
    const queued = this.waiting.get(agentId);
    if (queued) return queued; // one not yet begun will see everything done so far
    const next = this.inTurn(async () => {
      this.waiting.delete(agentId);
      const found: Finding[] = [];
      for (const s of [...this.open.values()]) if (s.agentId === agentId) found.push(...(await this.examine(s)));
      return found;
    });
    this.waiting.set(agentId, next);
    return next;
  }

  /** A session's terminal ended. */
  end(session: string): Promise<Finding[]> {
    return this.inTurn(async () => {
      const s = this.open.get(session);
      if (!s) return [];
      s.endedAt = Date.now();
      return this.lookAndClose(s, this.o.graceMs ?? GRACE_MS);
    });
  }

  /** Look at every open session, closing the ended ones whose processes are gone. */
  sweep(): Promise<Finding[]> {
    return this.inTurn(async () => {
      const found: Finding[] = [];
      for (const s of [...this.open.values()]) found.push(...(await this.lookAndClose(s, this.o.graceMs ?? GRACE_MS)));
      return found;
    });
  }

  /** What an earlier run of the app left open. */
  recover(): Promise<Finding[]> {
    return this.inTurn(async () => {
      const found: Finding[] = [];
      for (const s of [...this.open.values()]) if (s.endedAt !== undefined) found.push(...(await this.lookAndClose(s, 0)));
      this.schedule();
      return found;
    });
  }

  /** The app is quitting: a last look. A session whose processes survive is looked at again at the next start. */
  quit(): Promise<Finding[]> {
    this.stop();
    return this.inTurn(async () => {
      const found: Finding[] = [];
      for (const s of [...this.open.values()]) {
        s.endedAt ??= Date.now();
        found.push(...(await this.lookAndClose(s, 0)));
      }
      return found;
    });
  }

  private async lookAndClose(s: Session, grace: number): Promise<Finding[]> {
    // asked before looking: once nothing is running, this look sees all it did
    const running = s.endedAt !== undefined && (this.o.alive?.(s.agentId) ?? false);
    const found = await this.examine(s);
    if (s.endedAt !== undefined && !running && Date.now() - s.endedAt >= grace) this.drop(s.session);
    else if (s.endedAt !== undefined) this.saveSession(s);
    return found;
  }

  private look(folders: ScanFolders): ReturnType<typeof scanFolders> {
    return scanFolders(folders, { cache: this.cache, trusted: this.o.trusted, limits: this.o.limits, hooksPath: this.o.hooksPath?.() ?? null });
  }
  private covers(s: Session, look: { truncated: boolean }): void {
    if (!look.truncated || s.truncated) return;
    s.truncated = true;
    this.o.onTruncated?.(s.agentId);
  }

  private async examine(s: Session): Promise<Finding[]> {
    let judged: Judged[];
    try {
      const look = await this.look(s.folders);
      this.covers(s, look);
      judged = compare(s.baseline, look.items, { before: s.checkouts ?? [], now: look.checkouts });
    } catch (e) { this.o.log?.(`could not look at the folders of ${s.agentId}: ${message(e)}`); return []; }
    const found: Entry[] = [];
    for (const { item, verdict, behind } of judged) {
      const fingerprint = identity(item);
      const base = {
        id: randomUUID(), session: s.session, agentId: s.agentId, at: Date.now(), kind: item.kind, path: item.path, name: item.name,
        ...(item.value !== undefined ? { values: [item.value] } : {}),
        ...(behind.length ? { behind: behind.map((b) => b.name) } : {}),
        items: [item, ...behind]
      };
      const told = (): boolean => s.reported.includes(fingerprint) || [...this.entries, ...found].some((e) => e.outcome !== 'set-aside' && identity(e.items[0]) === fingerprint);
      if (verdict === 'changed') {
        if (told()) continue;
        s.reported.push(fingerprint);
        found.push({ ...base, outcome: 'changed' });
        continue;
      }
      try {
        const restore = await this.setAside(item, s.folders);
        if (restore) found.push({ ...base, outcome: 'set-aside', restore });
      } catch (e) {
        if (told()) continue;
        s.reported.push(fingerprint);
        found.push({ ...base, outcome: 'failed', error: message(e) });
      }
    }
    if (!found.length) return [];
    this.entries.push(...found);
    this.saveEntries();
    this.saveSession(s);
    const shown = found.map(view);
    this.o.onFound?.(shown);
    return shown;
  }

  // — acting —

  /** Only a file really inside a folder the agent may write is ever changed: no link is followed on the way to it. */
  private changeable(path: string, folders: ScanFolders): void {
    const folder = dirname(path);
    if (fold(real(folder)) !== fold(folder)) throw new Error(`${path} is reached through a link, so it was not changed`);
    if (!folders.writable.some((w) => isWithin(folder, real(w))) || folders.ignore.some((i) => isWithin(path, real(i)))) throw new Error(`${path} is not in a folder this agent may write`);
  }

  /** Make one thing unable to run; null when it is no longer there. */
  private async setAside(item: Item, folders: ScanFolders): Promise<Restore | null> {
    if (!exists(item.path)) return null;
    this.changeable(item.path, folders);
    if (item.kind !== 'git-setting' || item.name === UNREADABLE) return renameAside(item.path);
    const there = await readGitSettings(item.path);
    if (there && !there.some(([k, v]) => k === item.name && v === item.value)) return null;
    try {
      await this.editSettings(item.path, ['--fixed-value', '--unset-all', item.name, item.value as string], (entries) => !entries.some(([k, v]) => k === item.name && v === item.value));
      return { how: 'setting', file: item.path, key: item.name, value: item.value as string };
    } catch (e) {
      // the setting could not be taken out: the whole file goes, so that it cannot run
      this.o.log?.(`could not remove ${item.name} from ${item.path}: ${message(e)}`);
      return renameAside(item.path);
    }
  }

  /** Change one settings file with git, on a copy in the app's own folder, then put the result in its place. Nothing
   *  is written through a link: the new file replaces whatever name is there. */
  private async editSettings(file: string, args: string[], done: (entries: Array<[string, string | null]>) => boolean): Promise<void> {
    const workDir = join(this.o.dir, 'tmp');
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 3; attempt++) {
      const stat = lstatSync(file);
      const original = readFileBytes(file);
      if (!stat.isFile() || !original?.whole) throw new Error(`${file} cannot be read`);
      const copy = join(workDir, randomBytes(8).toString('hex'));
      const beside = join(dirname(file), `.${basename(file)}.mosbius-${randomBytes(6).toString('hex')}`);
      try {
        writeFileSync(copy, original.data, { mode: 0o600 });
        await runGit(['config', '--file', copy, ...args]);
        const entries = await readGitSettings(copy);
        if (!entries || !done(entries)) throw new Error(`${file} could not be changed`);
        writeFileSync(beside, readFileSync(copy), { flag: 'wx', mode: stat.mode & 0o777 });
        chmodSync(beside, stat.mode & 0o777);
        if (readFileBytes(file)?.data.equals(original.data) !== true) continue; // it changed meanwhile: again
        renameSync(beside, file);
        return;
      } finally {
        rmSync(copy, { force: true });
        rmSync(beside, { force: true });
      }
    }
    throw new Error(`${file} kept changing`);
  }

  // — the list —

  list(): Finding[] { return this.entries.map(view); }

  /** Put back what was set aside, and let it be from now on: it joins every open session's record, so a later change to
   *  it is reported rather than taken away. For a change, or something that could not be set aside, accept it as it is. */
  keep(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.inTurn(async () => {
      const entry = this.entries.find((e) => e.id === id);
      if (!entry) return { ok: false as const, error: 'This is no longer in the list.' };
      try {
        const r = entry.restore;
        if (r?.how === 'rename' || r?.how === 'link') restorePlace(entry.path, r);
        else if (r) {
          if (fold(real(dirname(r.file))) !== fold(dirname(r.file))) throw new Error(`${r.file} is now reached through a link.`);
          await this.editSettings(r.file, ['--add', r.key, r.value], (entries) => entries.some(([k, v]) => k === r.key && v === r.value));
        }
      } catch (e) {
        return { ok: false as const, error: message(e) };
      }
      this.accept(entry.items);
      this.entries = this.entries.filter((e) => e.id !== id);
      this.saveEntries();
      return { ok: true as const };
    });
  }

  /** Make these part of every open session's record, in place of what it held there, and these checkouts known to it. */
  private accept(items: Item[], checkouts: Checkout[] = []): void {
    const place = (i: Item): string => (i.kind === 'git-setting' ? identity(i) : itemKey(i));
    const places = new Set(items.map(place));
    for (const s of this.open.values()) {
      s.baseline = [...s.baseline.filter((b) => !places.has(place(b))), ...items.map((i) => ({ ...i, runs: true }))];
      if (checkouts.length) s.checkouts = [...(s.checkouts ?? []), ...checkouts];
      this.saveSession(s);
    }
  }

  /** Take it off the list; what was set aside stays so. */
  dismiss(id: string): boolean {
    if (!this.entries.some((e) => e.id === id)) return false;
    this.entries = this.entries.filter((e) => e.id !== id);
    this.saveEntries();
    return true;
  }
}

const view = ({ items: _i, restore: _r, ...finding }: Entry): Finding => finding;

/** The git folder a repository or worktree folder uses: its `.git`, or the folder its `.git` file leads into (for a
 *  worktree, the repository's folder above `worktrees/<name>`). Null when there is none. */
function sharedGitFolder(top: string): string | null {
  const dot = join(top, '.git');
  try {
    if (statSync(dot).isDirectory()) return real(dot);
    const named = /^gitdir: (.*?)[\r\n]*$/.exec(readFileSync(dot, 'utf8'))?.[1];
    if (!named) return null;
    const target = resolve(top, named);
    return real(basename(dirname(target)) === 'worktrees' ? dirname(dirname(target)) : target);
  } catch { return null; }
}

/** The top of the repository a folder is in; the folder itself when it is in none. */
function topOf(folder: string): string {
  for (let dir = folder; dir !== dirname(dir); dir = dirname(dir)) if (exists(join(dir, '.git'))) return dir;
  return folder;
}

/** A file's content: what "keep" checks before putting it back. */
function contentHash(path: string): string {
  const stat = lstatSync(path);
  const read = readFileBytes(path);
  if (!read) throw new Error(`${path} cannot be read`);
  return hashOf(`${stat.size}:${hashOf(read.data)}`);
}

/** Put a file or link out of use beside where it was. A link renamed would still lead there, so a note replaces it. */
function renameAside(path: string): Restore {
  const stat = lstatSync(path);
  let aside = `${path}${SET_ASIDE}`;
  while (exists(aside)) aside = `${path}${SET_ASIDE}-${randomBytes(3).toString('hex')}`;
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(path);
    let folder = false;
    try { folder = statSync(path).isDirectory(); } catch { /* it leads nowhere yet */ }
    writeFileSync(aside, `A link Mosbius & Co set aside. It led to:\n${target}\n`, { flag: 'wx', mode: 0o600 });
    unlinkSync(path);
    return { how: 'link', aside, target, folder, hash: contentHash(aside) };
  }
  const hash = contentHash(path);
  renameSync(path, aside);
  // a hook also loses its permission to run, though never where the same file is also elsewhere
  if (stat.isFile() && stat.mode & 0o111 && stat.nlink === 1) chmodFile(aside, stat.mode & 0o7666);
  return { how: 'rename', aside, mode: stat.mode & 0o7777, hash };
}

function chmodFile(path: string, mode: number): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { fchmodSync(fd, mode); } finally { closeSync(fd); }
}

function restorePlace(path: string, r: Extract<Restore, { how: 'rename' | 'link' }>): void {
  if (fold(real(dirname(path))) !== fold(dirname(path))) throw new Error(`${path} is now reached through a link.`);
  if (exists(path)) throw new Error(`Something is at ${path} now. Move it away first.`);
  if (!exists(r.aside)) throw new Error(`The set-aside copy ${r.aside} is gone.`);
  if (!lstatSync(r.aside).isFile() || contentHash(r.aside) !== r.hash) throw new Error(`${r.aside} changed since it was set aside, so it was not put back.`);
  if (r.how === 'link') {
    symlinkSync(r.target, path, process.platform === 'win32' ? (r.folder ? 'junction' : 'file') : undefined);
    rmSync(r.aside, { force: true });
    return;
  }
  renameSync(r.aside, path);
  chmodFile(path, r.mode);
}

/** `git config` on a file in the app's own folder, inside the app's git sandbox. */
function runGit(args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const run = ownRepositoryGit(args);
    const child = spawn(run.file, run.args, { cwd: parse(process.execPath).root, env: run.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stderr?.on('data', (d) => { said += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); fail(e); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) done(); else fail(new Error(said.trim() || `git ended with ${code}`)); });
  });
}
