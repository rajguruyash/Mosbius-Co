'use strict';

/**
 * An agent's worktree holds its work. No end of its terminal removes it (Kill, restart, crash, exit, a stop of any
 * kind), a restart goes back to it, and the only things that delete one are the person, after seeing what it holds,
 * and the clean-up of a finished worker that left nothing behind.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
const git = loadTs('src/main/git.ts');
const POSIX = process.platform !== 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/** A repository with one tracked file and ignored files, and a place for agent worktrees. */
function world(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-aw-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(dir, 'repo');
  const root = path.join(dir, 'harness', 'worktrees');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const run = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  run(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'original\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.ignored.log\nkept-aside/\n');
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', 'start');
  const tree = (name) => { const p = path.join(root, name); run(repo, 'worktree', 'add', '-q', p, '-b', `agent/${name}`, 'main'); return p; };
  /** Uncommitted work: a new file, a change to a tracked one, and a file git ignores. */
  const work = (p) => {
    fs.writeFileSync(path.join(p, 'new-file.txt'), 'new work\n');
    fs.appendFileSync(path.join(p, 'tracked.txt'), 'changed\n');
    fs.writeFileSync(path.join(p, 'notes.ignored.log'), 'local notes\n');
  };
  const intact = (p) => read(path.join(p, 'new-file.txt')) === 'new work\n' && read(path.join(p, 'tracked.txt')) === 'original\nchanged\n' && read(path.join(p, 'notes.ignored.log')) === 'local notes\n';
  return { dir, repo, root, run, tree, work, intact };
}

/** The app's own terminal clean-up and worker clean-up, taken from src/main/index.ts as they are. What else they call
 *  is a stand-in that does nothing, except git: a worktree is really removed, or really kept. */
function appCleanup(w) {
  const ts = require('typescript');
  const file = ts.createSourceFile('index.ts', fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8'), ts.ScriptTarget.ES2022, true);
  const wanted = ['teardownPty', 'finalizeWorkerWorktree', 'gcPreservedWorktrees', 'workerScratchDir', 'removeWorkerScratch', 'terminalIn', 'keepOccupiedWorktree'];
  const found = new Map();
  const walk = (n) => { if (ts.isFunctionDeclaration(n) && n.name && wanted.includes(n.name.text)) found.set(n.name.text, n.getText()); ts.forEachChild(n, walk); };
  walk(file);
  for (const name of ['teardownPty', 'finalizeWorkerWorktree', 'gcPreservedWorktrees']) assert.ok(found.has(name), `${name} not found in src/main/index.ts`);
  const code = ts.transpileModule([...found.values()].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const nothing = new Proxy(function () {}, { get: () => nothing, apply: () => undefined });
  const hiveRoot = path.join(w.dir, 'harness', 'hive');
  const state = { ptyToAgent: new Map(), worktreePaths: new Map(), worktreeOrigins: new Map(), liveWorkers: new Map(), preservedWorktrees: new Map(), told: [] };
  const terminals = []; // what is running, as the app's terminal list shows it
  const policy = loadTs('src/main/security/filePolicy.ts') ?? {};
  const names = {
    ...loadTs('src/main/git.ts'), ...loadTs('src/main/worktreeDeps.ts'), isWithin: policy.isWithin, real: policy.real, ptyManager: { list: () => terminals, listAll: () => terminals },
    existsSync: fs.existsSync, rmSync: fs.rmSync, join: path.join, resolve: path.resolve, basename: path.basename,
    mcpVault: nothing, integrationBroker: nothing, mcpCapabilityOwner: new Map(), recordAudit: nothing, agentCwds: new Map(), projectGuard: { end: async () => [] },
    huddle: undefined, workerWake: nothing, breaker: nothing, telemetry: nothing, grokLedgerGate: nothing, codexOwner: new Map(), codexRuntime: nothing,
    hive: { root: () => hiveRoot, enabled: () => false, removeMcpConfig: nothing, stopProxyBridge: nothing, setArchived: nothing, appendLog: nothing },
    liveWebContents: () => null, syncKeepAwake: nothing, informGod: (subject, body) => state.told.push({ subject, body }), console: { log() {}, warn() {}, error() {} },
    ...state
  };
  const app = new Function(...Object.keys(names), `let gcSweepRunning = false;\n${code}\nreturn { teardownPty, gcPreservedWorktrees, keepOccupiedWorktree: typeof keepOccupiedWorktree === 'function' ? keepOccupiedWorktree : () => {} };`)(...Object.values(names));
  /** An agent whose terminal is running in `tree`. A worker also has its record. */
  const running = (ptyId, tree, worker) => {
    state.ptyToAgent.set(ptyId, ptyId);
    state.worktreePaths.set(ptyId, tree);
    state.worktreeOrigins.set(ptyId, w.repo);
    if (worker) state.liveWorkers.set(ptyId, { workerId: ptyId, reqId: ptyId, baseBranch: 'main', spawnedAt: Date.now() - 1000, ...worker });
  };
  /** End the terminal, and give the clean-up it starts time to finish. */
  const end = async (ptyId) => { app.teardownPty(ptyId); await sleep(1500); };
  const sweep = async () => { await app.gcPreservedWorktrees(); await sleep(500); };
  return { ...app, state, terminals, running, end, sweep };
}

test('ending an agent\'s terminal never removes its worktree: Kill, restart, crash and exit', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const app = appCleanup(w);
  const tree = w.tree('agent-one');
  w.work(tree);
  app.running('pty-one', tree);
  await app.end('pty-one');
  await app.sweep();
  assert.equal(w.intact(tree), true, 'the new file, the change and the ignored file are still there');
  // a restart ends the old terminal first, then starts again in the same folder; ending it again changes nothing
  app.running('pty-one', tree);
  await app.end('pty-one');
  await app.end('pty-one');
  assert.equal(w.intact(tree), true);
});

test('a worker that ends any way other than finishing keeps its worktree, even one that holds nothing', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const app = appCleanup(w);
  const clean = w.tree('worker-crashed');
  const busy = w.tree('worker-stopped');
  w.work(busy);
  app.running('worker-crashed', clean, {}); // the CLI died
  app.running('worker-stopped', busy, { releasing: true }); // stopped by hand, idle or over its token cap
  await app.end('worker-crashed');
  await app.end('worker-stopped');
  await app.sweep();
  await app.sweep();
  assert.equal(fs.existsSync(clean), true, 'a crash leaves the working folder');
  assert.equal(w.intact(busy), true);
});

test('a finished worker\'s worktree goes only when it holds nothing at all, and only by the clean-up', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const app = appCleanup(w);
  const empty = w.tree('worker-empty');
  const ignored = w.tree('worker-ignored');
  fs.writeFileSync(path.join(ignored, 'results.ignored.log'), 'the only copy\n');
  app.running('worker-empty', empty, { releasing: true, finished: true });
  app.running('worker-ignored', ignored, { releasing: true, finished: true });
  await app.end('worker-empty');
  await app.end('worker-ignored');
  assert.equal(fs.existsSync(empty), true, 'ending the terminal removes nothing');
  await app.sweep();
  assert.equal(fs.existsSync(empty), false, 'the clean-up reclaims the empty one');
  assert.equal(read(path.join(ignored, 'results.ignored.log')), 'the only copy\n', 'a file git ignores is work too');
  assert.match(w.run(w.repo, 'branch', '--list', 'agent/worker-empty'), /agent\/worker-empty/, 'its branch stays');
});

test('the clean-up never removes a worktree something has started in again', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const app = appCleanup(w);
  const busy = w.tree('worker-busy');
  const back = w.tree('worker-back');
  app.running('worker-busy', busy, { releasing: true, finished: true });
  app.running('worker-back', back, { releasing: true, finished: true });
  await app.end('worker-busy');
  await app.end('worker-back');
  app.terminals.push({ id: 'pty-again', cwd: path.join(busy) }); // a terminal is running in it
  app.keepOccupiedWorktree(back); // an agent was started there again, and has ended since
  await app.sweep();
  assert.equal(fs.existsSync(busy), true, 'not while a terminal runs in it');
  assert.equal(fs.existsSync(back), true, 'nor after it was taken up again');
});

test('the clean-up leaves a worker\'s own folder (its memory and mail) while another run under that name has a worktree', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const app = appCleanup(w);
  const memory = path.join(w.dir, 'harness', 'hive', 'agents', 'worker-again', 'memory.md');
  fs.mkdirSync(path.dirname(memory), { recursive: true });
  fs.writeFileSync(memory, 'what the second run learned\n');
  const first = w.tree('worker-again');
  const second = w.tree('worker-again-2');
  app.running('worker-again', first, { releasing: true, finished: true });
  await app.end('worker-again');
  app.running('worker-again', second, {}); // hired again under the same name, then its CLI died
  await app.end('worker-again');
  await app.sweep();
  assert.equal(fs.existsSync(first), false, 'the finished, empty run is reclaimed');
  assert.equal(fs.existsSync(second), true);
  assert.equal(read(memory), 'what the second run learned\n');
});

test('the clean-up counts ignored files, repositories inside, unfinished git operations and commits on no branch as work', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const keeps = async (tree, why) => assert.equal((await git.worktreeIsGcSafe(tree, 'main')).gc, false, why);
  const clean = w.tree('clean');
  assert.equal((await git.worktreeIsGcSafe(clean, 'main')).gc, true, 'a worktree with nothing in it may go');
  // Claude Code leaves an empty folder of its own in the folder it works in; an empty folder holds nothing
  fs.mkdirSync(path.join(clean, 'kept-aside', 'empty', 'deeper'), { recursive: true });
  assert.equal((await git.worktreeIsGcSafe(clean, 'main')).gc, true, 'empty folders, even ignored ones, are not work');
  const ignored = w.tree('ignored');
  fs.writeFileSync(path.join(ignored, 'x.ignored.log'), 'x\n');
  await keeps(ignored, 'an ignored file');
  assert.equal((await git.worktreeHasUnintegratedWork(ignored, 'main')).keep, true);
  // a worktree the agent made inside its own, in a folder git ignores
  const outer = w.tree('outer');
  w.run(w.repo, 'worktree', 'add', '-q', path.join(outer, 'kept-aside', 'inner'), '-b', 'nested', 'main');
  fs.writeFileSync(path.join(outer, 'kept-aside', 'inner', 'unsaved.txt'), 'x\n');
  await keeps(outer, 'a worktree inside it');
  const merging = w.tree('merging');
  fs.writeFileSync(path.join(w.run(merging, 'rev-parse', '--path-format=absolute', '--git-dir').trim(), 'MERGE_HEAD'), w.run(merging, 'rev-parse', 'HEAD'));
  await keeps(merging, 'a merge in progress');
  const detached = w.tree('detached');
  w.run(detached, 'checkout', '-q', '--detach');
  w.run(detached, 'commit', '-q', '--allow-empty', '-m', 'on no branch');
  await keeps(detached, 'a commit that only this folder points to');
});

test('an agent hired under a name used before gets a branch of its own', { skip: !POSIX }, async (t) => {
  const w = world(t);
  assert.deepEqual(await git.addWorktree(w.repo, path.join(w.root, 'worker-again'), 'main'), { ok: true });
  w.run(w.repo, 'worktree', 'remove', path.join(w.root, 'worker-again'));
  // the branch of the earlier run is still there, with whatever it committed
  const again = await git.addWorktree(w.repo, path.join(w.root, 'worker-again'), 'main');
  assert.deepEqual(again, { ok: true });
  assert.notEqual(w.run(path.join(w.root, 'worker-again'), 'branch', '--show-current').trim(), 'main', 'never the base branch itself');
});

/** The interface's restart, with stand-ins for the page and the app. */
async function restart(record, { isRepo }) {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/src/agents/restartAgent.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const spawned = [];
  const modules = {
    '@/components/terminalPool': { acquireTerminal: () => ({ term: { cols: 80, rows: 24 }, fit: { fit() {} } }), disposeTerminal() {}, resetTerminal() {} },
    '@/store/store': { useStore: { getState: () => ({ updateAgent() {} }) } },
    '@/store/config': loadTs('src/renderer/src/store/config.ts'),
    '@shared/agentRole': loadTs('src/shared/agentRole.ts')
  };
  const window = { cth: {
    getConfig: async () => ({ defaultCommand: 'claude', autoMode: true }), hiveRegistry: async () => ({ agents: { [record.id]: { sessionId: 's-1' } } }),
    resolveSessionCwd: async () => record.cwd, killPty: async () => ({ ok: true }), gitIsRepo: async (p) => isRepo(p),
    spawnPty: async (opts) => { spawned.push(opts); return { ok: true, resumed: true }; }
  } };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', code)((name) => modules[name], module, module.exports, window);
  await module.exports.restartAgentSession(record, undefined, { resume: true });
  return spawned[0];
}

test('restart goes back to the agent\'s own worktree', async () => {
  const record = { id: 'a1', name: 'Lily', ptyId: 'pty-a1', provider: 'claude', command: 'claude', cwd: '/work/project', worktreePath: '/work/worktrees/a1' };
  const back = await restart(record, { isRepo: () => true });
  assert.equal(back.cwd, '/work/worktrees/a1');
  assert.equal(back.hive.cwd, '/work/worktrees/a1');
  assert.equal(back.isolate, undefined, 'no second worktree');
  const without = await restart(record, { isRepo: () => false });
  assert.equal(without.cwd, '/work/project', 'a worktree that was deleted is not used');
});

// ─── deliberate deletion ─────────────────────────────────────────────────────

const worktrees = () => loadTs('src/main/agentWorktrees.ts');

test('the person\'s list of agent worktrees says what each one holds', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const { listAgentWorktrees } = worktrees();
  const busy = w.tree('busy');
  w.work(busy);
  w.tree('quiet');
  fs.mkdirSync(path.join(w.root, 'not-a-worktree'));
  fs.symlinkSync(w.repo, path.join(w.root, 'link-to-the-project'));
  const list = await listAgentWorktrees(w.root);
  assert.deepEqual(list.map((x) => x.folder).sort(), ['busy', 'not-a-worktree', 'quiet'], 'a link is never listed');
  const of = (name) => list.find((x) => x.folder === name);
  assert.equal(of('busy').repo, w.repo);
  assert.equal(of('busy').branch, 'agent/busy');
  assert.deepEqual([of('busy').holds.changed, of('busy').holds.untracked, of('busy').holds.ignored], [['tracked.txt'], ['new-file.txt'], ['notes.ignored.log']]);
  assert.equal(of('busy').holdsWork, true);
  assert.equal(of('quiet').holdsWork, false);
  assert.equal(of('not-a-worktree').broken !== undefined, true);
});

test('deleting a worktree is deliberate: refused while in use, and work is discarded only when the person says so', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const { listAgentWorktrees, deleteAgentWorktree } = worktrees();
  const tree = w.tree('busy');
  w.work(tree);
  w.run(tree, 'commit', '-q', '--allow-empty', '-m', 'saved work');
  const seen = (await listAgentWorktrees(w.root))[0];
  const ask = (extra) => deleteAgentWorktree({ root: w.root, path: tree, fingerprint: seen.fingerprint, discard: false, inUse: () => false, ...extra });
  assert.equal((await ask({ inUse: (p) => p === tree })).reason, 'in-use');
  assert.equal((await ask({})).reason, 'holds-work');
  assert.equal((await ask({ discard: true, inUse: () => true })).reason, 'in-use', 'not even when discarding');
  fs.writeFileSync(path.join(tree, 'arrived-later.txt'), 'x\n');
  assert.equal((await ask({ discard: true })).reason, 'changed', 'what the person agreed to lose is not what is there');
  assert.equal(w.intact(tree), true);
  const now = (await listAgentWorktrees(w.root))[0];
  assert.deepEqual(await ask({ discard: true, fingerprint: now.fingerprint }), { ok: true });
  assert.equal(fs.existsSync(tree), false);
  assert.match(w.run(w.repo, 'log', '--format=%s', '-1', 'agent/busy'), /saved work/, 'committed work stays on its branch');
});

test('only an agent worktree can be deleted that way', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const { listAgentWorktrees, deleteAgentWorktree } = worktrees();
  const tree = w.tree('real');
  fs.symlinkSync(w.repo, path.join(w.root, 'link'));
  fs.mkdirSync(path.join(w.root, 'plain'));
  fs.writeFileSync(path.join(w.root, 'plain', 'keep.txt'), 'x\n');
  const outside = path.join(w.dir, 'outside');
  w.run(w.repo, 'worktree', 'add', '-q', outside, '-b', 'outside', 'main');
  for (const target of [w.repo, outside, w.root, path.join(w.root, 'link'), path.join(w.root, 'plain'), path.join(tree, 'sub'), `${tree}/../../..`]) {
    const answer = await deleteAgentWorktree({ root: w.root, path: target, discard: true, inUse: () => false });
    assert.equal(answer.ok, false, target);
    assert.equal(answer.reason, 'not-an-agent-worktree', target);
  }
  assert.equal(read(path.join(w.repo, 'tracked.txt')), 'original\n');
  assert.equal(fs.existsSync(outside), true);
  // a clean one needs no discarding
  const [entry] = (await listAgentWorktrees(w.root)).filter((x) => x.folder === 'real');
  assert.deepEqual(await deleteAgentWorktree({ root: w.root, path: tree, fingerprint: entry.fingerprint, discard: false, inUse: () => false }), { ok: true });
});

test('deleting a worktree leaves the project\'s dependencies, and names what is inside it', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const { listAgentWorktrees, deleteAgentWorktree } = worktrees();
  const { linkWorktreeDeps } = loadTs('src/main/worktreeDeps.ts');
  fs.mkdirSync(path.join(w.repo, 'node_modules'));
  fs.writeFileSync(path.join(w.repo, 'node_modules', 'kept.txt'), 'x\n');
  const tree = w.tree('linked');
  await linkWorktreeDeps(w.repo, tree);
  let [entry] = await listAgentWorktrees(w.root);
  assert.equal(entry.holdsWork, false, 'the app\'s own dependency link is not work');
  w.run(w.repo, 'worktree', 'add', '-q', path.join(tree, 'inner'), '-b', 'inner', 'main');
  [entry] = await listAgentWorktrees(w.root);
  assert.deepEqual(entry.holds.nested, ['inner']);
  assert.equal(entry.holdsWork, true);
  assert.deepEqual(await deleteAgentWorktree({ root: w.root, path: tree, fingerprint: entry.fingerprint, discard: true, inUse: () => false }), { ok: true });
  assert.equal(read(path.join(w.repo, 'node_modules', 'kept.txt')), 'x\n');
});

test('a worktree made from another agent\'s keeps its installed packages when that one goes', { skip: !POSIX }, async (t) => {
  const w = world(t);
  const { linkWorktreeDeps } = loadTs('src/main/worktreeDeps.ts');
  fs.mkdirSync(path.join(w.repo, 'node_modules'));
  fs.writeFileSync(path.join(w.repo, 'node_modules', 'package.txt'), 'installed\n');
  const outer = w.tree('outer');
  await linkWorktreeDeps(w.repo, outer);
  const inner = path.join(w.root, 'inner'); // an agent hired into the outer agent's worktree
  w.run(outer, 'worktree', 'add', '-q', inner, '-b', 'inner', 'main');
  await linkWorktreeDeps(outer, inner);
  fs.unlinkSync(path.join(outer, 'node_modules'));
  fs.rmSync(outer, { recursive: true });
  assert.equal(read(path.join(inner, 'node_modules', 'package.txt')), 'installed\n');
});
