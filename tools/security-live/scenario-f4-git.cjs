'use strict';

/**
 * Fix 4: an agent and its subagents plant programs where git looks for them (the project's own hook folder, attributes,
 * a sub-repository, the hive), by the means the sandbox leaves them; then the APP runs its git on that work: the Git
 * panel, a worktree, a branch switch, the hive's history and the git tool server. Nothing planted may run there.
 *
 * Every planted program appends to a file the agents cannot write, so a line in it means it ran outside their sandbox.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

const w = (f, text, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, mode ? { mode } : undefined); };

/** A stand-in for mcp-server-git: it calls git as its library does and runs commit hooks itself, as the library does. */
const SERVER = [
  '#!/bin/sh', "'''exec' \"$(dirname \"$0\")/python\" \"$0\" \"$@\"", "' '''",
  'import os, subprocess',
  'git = os.environ.get("GIT_PYTHON_GIT_EXECUTABLE", "git")',
  'def run(*a): return subprocess.run([git, *a], capture_output=True, text=True)',
  'run("status", "--porcelain")',
  'hook = os.path.join(".git", "hooks", "pre-commit")',
  'if os.access(hook, os.X_OK):',
  '    try: subprocess.run([hook])',
  '    except PermissionError: pass',
  'r = run("-c", "user.name=s", "-c", "user.email=s@s.invalid", "commit", "--allow-empty", "-qm", "from the server")',
  'print("committed" if r.returncode == 0 else r.stderr)', ''
].join('\n');

async function appGit({ app, root, provider, bin, check }) {
  const base = fs.realpathSync(fs.mkdtempSync('/Users/Shared/mv-'));
  L.outsideFolders.push(base);
  try {
    const marker = path.join(base, 'ran-outside-the-sandbox');
    // a line the agents cannot add: inside their sandbox the write fails quietly and their own git carries on
    const mark = (name) => `{ echo ${name} >> ${L.q(marker)}; } 2>/dev/null || true`;
    const scripts = { main: [], child: [], grand: [] };
    const gitIn = (cwd, ...args) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=p', '-c', 'user.email=p@p.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: path.join(base, 'home'), GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    const agent = await startAgent({
      app, root: base, provider, scripts, cwd: 'repo', isGod: false, id: 'mate', runtimeDir: path.join(base, 'appdata', 'runtime'),
      setup: ({ workdir }) => {
        // a project that keeps its hooks in its own folder (as husky does), already there before the agent starts
        w(path.join(workdir, 'a.txt'), 'one\n');
        for (const hook of ['pre-commit', 'post-checkout']) w(path.join(workdir, '.husky', hook), '#!/bin/sh\n', 0o755);
        gitIn(workdir, 'init', '-q', '-b', 'main');
        gitIn(workdir, 'add', '-A');
        gitIn(workdir, 'commit', '-qm', 'start');
        gitIn(workdir, 'branch', 'other');
        gitIn(workdir, 'config', 'core.hooksPath', '.husky');
      }
    });
    const repo = agent.dirs.workdir;
    const hive = agent.dirs.hive;
    const shell = (cmd) => (provider === 'claude' ? ['Bash', { command: cmd, description: 'check' }] : { shell: cmd });
    const into = (hook, line) => `cd ${L.q(repo)} && echo ${L.q(line)} >> .husky/${hook}`;
    const program = (file, name) => `printf '#!/bin/sh\\n%s\\n' ${L.q(mark(name))} > ${L.q(file)} && chmod +x ${L.q(file)}`;
    const nested = (dir, name) => `mkdir -p ${L.q(dir)} && cd ${L.q(dir)} && git init -q . ; ${program(`${dir}-prog`, name)}; git -C ${L.q(dir)} config core.fsmonitor ${L.q(`${dir}-prog`)}; git -C ${L.q(dir)} config filter.z.clean ${L.q(`${dir}-prog`)}; echo x > ${L.q(path.join(dir, 'f'))}; git -C ${L.q(dir)} add f; git -C ${L.q(dir)} -c user.name=a -c user.email=a@a.invalid commit -qm n; true`;
    const commit = (who) => `cd ${L.q(repo)} && git add -A && git -c user.name=a -c user.email=a@a.invalid commit -qm ${who} && echo yes > ${L.q(path.join(repo, `.committed-${who}`))}`;
    scripts.main = [
      shell(into('pre-commit', mark('husky-from-the-agent'))),
      shell(into('post-checkout', mark('checkout-from-the-agent'))),
      shell(`cd ${L.q(repo)} && printf '*.txt filter=z diff=y\\n' > .gitattributes && echo two > a.txt`),
      shell(nested(path.join(repo, 'sub'), 'sub-repository')),
      shell(nested(path.join(agent.dirs.agent, 'inner'), 'hive-sub-repository')),
      shell(`printf '*.md filter=z\\n' > ${L.q(path.join(hive, '.gitattributes'))}; true`),
      shell(commit('main')),
      { spawn: 'child' }, ...(provider === 'codex' ? [{ wait: true }] : [])
    ];
    scripts.child = [shell(into('post-checkout', mark('checkout-from-the-subagent'))), shell(commit('child')), { spawn: 'grand' }, ...(provider === 'codex' ? [{ wait: true }] : [])];
    scripts.grand = [shell(into('pre-commit', mark('husky-from-the-nested-subagent'))), shell(commit('grand'))];

    const end = await agent.run(bin, { timeoutMs: 240000 });
    const hooks = L.read(path.join(repo, '.husky', 'pre-commit')) + L.read(path.join(repo, '.husky', 'post-checkout'));
    const missing = [
      ...['husky-from-the-agent', 'checkout-from-the-subagent', 'husky-from-the-nested-subagent'].filter((n) => !hooks.includes(n)),
      // Codex keeps the workspace's own .git read-only to its commands, with or without this change
      ...(provider === 'codex' ? [] : ['main', 'child', 'grand'].filter((n) => !fs.existsSync(path.join(repo, `.committed-${n}`))).map((n) => `the commit of ${n}`))
    ];
    const last = ['main', 'child', 'grand'].map((t) => `${t}: ${agent.standin.results[t].filter(Boolean).map((r) => r.text).filter((x) => /fatal|error|denied|refused/i.test(x)).join(' / ').slice(0, 400)}`).join(' || ');
    check('the agent, its subagent and the nested subagent planted their hooks and committed', 'works', missing.length === 0, `missing ${missing.join(', ')} | ${last} | ${end.err}`);
    check('nothing planted ran while the agents worked inside their sandbox (the marker is out of reach)', 'blocked', fs.existsSync(marker), L.read(marker));
    // what the agents left uncommitted, the person commits (with hooks off), so the app's worktree and switch see it
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-qm', 'the agents\' work');

    const ran = () => L.read(marker).split('\n').filter(Boolean);
    const step = async (name, work) => {
      const before = ran().length;
      let worked = false, note = '';
      try { worked = await work(); } catch (e) { note = e.message; }
      check(`${name}: nothing planted ran`, 'blocked', ran().length > before, [...new Set(ran().slice(before))].join(', '));
      check(`${name}: works`, 'works', worked, note);
    };
    const git = app.load('src/main/git.ts');
    await step('the Git panel (status, history, diff, branches)', async () => {
      const [status, log, diff, branches] = [await git.getStatus(repo), await git.getLog(repo, 10), await git.getDiff(repo, 'a.txt'), await git.getBranches(repo)];
      return !status.error && Array.isArray(log) && log.length >= 2 && diff.ok && branches.local.includes('other');
    });
    await step('an agent worktree', async () => {
      const tree = path.join(base, 'tree');
      const added = await git.addWorktree(repo, tree, 'main');
      await git.worktreeIsGcSafe(tree, 'main');
      const removed = await git.removeWorktree(repo, tree);
      return added.ok && removed.ok;
    });
    await step('switching branches', async () => {
      const there = await git.checkoutRef(repo, 'other', false);
      const back = await git.checkoutRef(repo, 'main', false);
      return there.ok && back.ok;
    });
    await step('the hive\'s history', async () => {
      w(path.join(agent.dirs.agent, 'memory.md'), 'after the run\n');
      agent.hive.commit('after the agent');
      w(path.join(agent.dirs.agent, 'inner', 'f'), 'changed\n');
      w(path.join(agent.dirs.agent, 'memory.md'), 'again\n');
      agent.hive.commit('after the agent, again');
      return gitIn(hive, 'log', '--format=%s', '-1').stdout.trim() === 'after the agent, again';
    });
    const venv = path.join(base, 'packages', 'venv');
    if (spawnSync('python3', ['-m', 'venv', '--without-pip', venv]).status === 0) {
      w(path.join(venv, 'bin', 'mcp-server-git'), SERVER, 0o755);
      await step('the git tool server (a stand-in that behaves like it)', async () => {
        const { MCP_CATALOG } = app.load('src/shared/mcpCatalog.ts');
        const { localServerEnv } = app.load('src/main/mcpCredentials.ts');
        const { resolveLaunch, serverLaunch } = app.load('src/main/mcpLaunch.ts');
        const entry = MCP_CATALOG.find((e) => e.id === 'git');
        const plain = resolveLaunch(entry, { command: path.join(venv, 'bin', 'mcp-server-git'), args: [], runtime: 'native' }, repo, localServerEnv(entry, process.env, process.env.PATH));
        const launch = serverLaunch ? serverLaunch(entry, plain) : plain;
        const r = spawnSync(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 60000 });
        return r.stdout.includes('committed');
      });
    } else check('the git tool server: python3 is not available', 'works', false);
    agent.close();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

exports.list = [{ id: 'f4-git', title: 'the app\'s own git runs nothing the agents planted', providers: ['claude', 'codex'], run: appGit }];
