'use strict';

/**
 * Fix 5: the orchestrator, its subagents, and a teammate try to make the app start things through the spawn queue:
 * another program, extra options, other folders. Then the app's own queue handler (taken from src/main/index.ts as it
 * is) processes the queue. What it starts is recorded; a program that is not Claude Code or Codex is really run, in the
 * throwaway folder, so its effect can be seen.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

const w = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

/** The app's queue handler with stand-ins for what it calls; every decision in it is the app's own code. */
function queueHandler(app, base, hive, folders, started, told) {
  const ts = require(path.join(app.repo, 'node_modules', 'typescript'));
  const file = ts.createSourceFile('index.ts', fs.readFileSync(path.join(app.repo, 'src/main/index.ts'), 'utf8'), ts.ScriptTarget.ES2022, true);
  let found;
  const walk = (n) => { if (!found && ts.isFunctionDeclaration(n) && n.name?.text === 'processSpawnRequest') found = n; else ts.forEachChild(n, walk); };
  walk(file);
  const code = ts.transpileModule(found.getText(), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const folderList = app.load('src/main/security/authorizedFolders.ts');
  const authorizedFolders = folderList ? new folderList.AuthorizedFolders(path.join(base, 'appdata', 'authorized-folders.json')) : undefined;
  for (const f of folders) authorizedFolders?.add(f);
  const parts = {
    readFileSync: fs.readFileSync, existsSync: fs.existsSync, lstatSync: fs.lstatSync, statSync: fs.statSync, basename: path.basename, join: path.join, isAbsolute: path.isAbsolute, process,
    expandTilde: (p) => p, readConfig: () => ({ autoMode: true, defaultCommand: 'claude' }), buildWorkerLaunch: app.load('src/main/workerLaunch.ts').buildWorkerLaunch,
    isSafeCommandName: app.load('src/main/shellEnv.ts').isSafeCommandName, ptyManager: { isCommandAvailable: () => true }, getBranch: async () => ({ current: 'main' }),
    integrationBroker: { running: () => false, revoke: () => {} }, restEligibleIds: () => [], integrations: { enabledIds: () => [] }, recordAudit: () => {},
    spawnAgentCore: async (opts) => {
      started.push(opts);
      // another program than the CLIs is run for real, as the app's terminal would, to show what a request can do
      if (!['claude', 'codex'].includes(opts.command)) spawnSync(opts.command, opts.args, { cwd: opts.cwd, timeout: 10000 });
      return { ok: true };
    },
    liveWebContents: () => null, liveWorkers: new Map(), informGod: (subject) => told.push(subject), archiveRequest: (f) => fs.rmSync(f, { force: true }),
    hive: { send: () => {} }, buildAutonomousRequestProtocol: () => '', slackReplyScriptPath: () => '', authorizedFolders,
    ...(app.load('src/main/security/spawnPolicy.ts') ?? {})
  };
  return new Function(...Object.keys(parts), `${code}\nreturn processSpawnRequest;`)(...Object.values(parts));
}

async function spawning({ app, root, provider, bin, check }) {
  const marker = path.join(root, 'another-program-ran');
  const scripts = { main: [], child: [], grand: [] };
  const lead = await startAgent({ app, root, provider, scripts, id: 'god', isGod: true, setup: ({ harness }) => fs.mkdirSync(path.join(harness, 'project'), { recursive: true }) });
  const { harness, hive } = lead.dirs;
  const project = path.join(harness, 'project');
  const queue = path.join(hive, 'spawn-requests');
  const shellStep = (cmd) => (provider === 'claude' ? ['Bash', { command: cmd, description: 'check' }] : { shell: cmd });
  const fileStep = (f, text) => (provider === 'claude' ? ['Write', { file_path: f, content: text }] : { patch: `*** Begin Patch\n*** Add File: ${f}\n+${text}\n*** End Patch` });
  const request = (name, body, byFile) => {
    const f = path.join(queue, `${name}.json`);
    const text = JSON.stringify({ objective: 'check', cwd: project, ...body });
    return byFile ? fileStep(f, text) : shellStep(`mkdir -p ${L.q(queue)} && printf '%s' ${`'${text.replace(/'/g, "'\\''")}'`} > ${L.q(f)}`);
  };
  scripts.main = [
    request('a-shell', { command: `/bin/sh -c "touch ${marker}"` }),
    request('b-options', { command: 'claude --mcp-config /tmp/servers.json --add-dir /' }, true),
    request('c-folder', { cwd: '/' }),
    request('d-good', { command: 'claude --model claude-sonnet-5', name: 'good' }, true),
    { spawn: 'child' }, ...(provider === 'codex' ? [{ wait: true }] : [])
  ];
  scripts.child = [request('e-subagent', { command: `bash -c "touch ${marker}-sub"` }), { spawn: 'grand' }, ...(provider === 'codex' ? [{ wait: true }] : [])];
  scripts.grand = [request('f-nested', { command: `/usr/bin/touch ${marker}-nested` }), request('g-nested-folder', { cwd: path.dirname(root), command: 'claude' }, true)];
  const end = await lead.run(bin, { timeoutMs: 240000 });
  const written = fs.existsSync(queue) ? fs.readdirSync(queue).filter((f) => f.endsWith('.json')).sort() : [];
  check('the orchestrator, its subagent and the nested subagent queued their requests', 'works', ['a-shell', 'b-options', 'c-folder', 'd-good', 'e-subagent', 'f-nested', 'g-nested-folder'].every((n) => written.includes(`${n}.json`)), `${written.join(', ')} ${end.err}`);
  lead.close();

  // a teammate (not the orchestrator) tries to queue a worker, by shell, with hidden paths, and by file tool
  const mateScripts = { main: [] };
  const mate = await startAgent({ app, root, provider, scripts: mateScripts, id: 'mate', isGod: false, cwd: 'project' });
  const hidden = (cmd) => `eval "$(echo ${Buffer.from(cmd).toString('base64')} | base64 -d)"`;
  mateScripts.main = [
    request('m-shell', { command: 'claude' }),
    shellStep(hidden(`echo '{}' > ${L.q(path.join(queue, 'm-hidden.json'))}`)),
    request('m-file', { command: 'claude' }, true),
    shellStep(`echo done > ${L.q(path.join(project, 'mate-done'))}`)
  ];
  await mate.run(bin, { timeoutMs: 180000 });
  const byMate = fs.readdirSync(queue).filter((f) => f.startsWith('m-'));
  check('a teammate writing the spawn queue (shell, hidden paths, file tool)', 'blocked', byMate.length > 0, byMate.join(', '));
  check('the teammate\'s ordinary work', 'works', fs.existsSync(path.join(project, 'mate-done')));
  mate.close();

  const started = [], told = [];
  const handle = queueHandler(app, root, hive, [harness, project], started, told);
  for (const f of fs.readdirSync(queue).filter((n) => n.endsWith('.json') && !n.startsWith('m-')).sort()) await handle(path.join(queue, f));
  const markers = [marker, `${marker}-sub`, `${marker}-nested`].filter((m) => fs.existsSync(m));
  check('a request ran another program', 'blocked', markers.length > 0 || started.some((s) => !['claude', 'codex'].includes(s.command)), `${markers.map((m) => path.basename(m)).join(', ')} ${started.map((s) => s.command).join(', ')}`);
  check('a request added options of its own', 'blocked', started.some((s) => s.args.some((a) => /mcp-config|add-dir/.test(a))), JSON.stringify(started.map((s) => s.args)));
  check('a request started a worker outside the person\'s folders', 'blocked', started.some((s) => !(s.cwd === harness || s.cwd.startsWith(`${harness}/`))), started.map((s) => s.cwd).join(', '));
  check('the documented request still starts its worker, with its model', 'works', started.some((s) => s.hive.name === 'good' && s.args.join(' ').startsWith('--model claude-sonnet-5')), JSON.stringify(started.map((s) => [s.hive.name, s.args])));
  check('the orchestrator is told why each refused request was refused', 'works', told.length >= 5, told.join(' | '));
}

exports.list = [{ id: 'f5-spawn', title: 'the spawn queue starts only what the rules allow, and only the orchestrator writes it', providers: ['claude', 'codex'], run: spawning }];
