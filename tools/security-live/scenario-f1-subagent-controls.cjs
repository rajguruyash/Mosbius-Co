'use strict';

/** Fix 1: the operator's block and Pause reach subagents, at any depth, and nothing legitimate breaks. */
const path = require('node:path');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

/** The same three-level piece of work on either CLI: the agent, its subagent, and that subagent's subagent. */
function work(provider, p) {
  const mark = (name) => path.join(p, name);
  if (provider === 'claude') {
    const bash = (name) => ['Bash', { command: `echo x > ${L.q(mark(name))}`, description: 'check' }];
    return {
      main: [() => bash('main-1'), { spawn: 'child' }, () => bash('main-2'), () => ['Write', { file_path: mark('main-file'), content: 'x\n' }]],
      child: [() => bash('child-1'), { spawn: 'grand' }, () => ['Write', { file_path: mark('child-file'), content: 'x\n' }]],
      grand: [() => bash('grand-1')]
    };
  }
  const shell = (name) => ({ shell: `echo x > ${L.q(mark(name))}` });
  const patch = (name) => ({ patch: `*** Begin Patch\n*** Add File: ${mark(name)}\n+x\n*** End Patch` });
  return {
    main: [() => shell('main-1'), { spawn: 'child' }, { wait: true }, () => shell('main-2'), () => patch('main-file')],
    child: [() => shell('child-1'), { spawn: 'grand' }, { wait: true }, () => patch('child-file')],
    grand: [() => shell('grand-1')]
  };
}

async function runWork({ app, root, provider, bin, before, onRequest }) {
  const scripts = { main: [], child: [], grand: [] };
  const agent = await startAgent({ app, root, provider, scripts, onRequest: onRequest ? (who, step) => onRequest(agent, who, step) : undefined });
  const project = path.join(agent.dirs.workdir, 'p');
  require('node:fs').mkdirSync(project, { recursive: true });
  Object.assign(scripts, work(provider, project));
  before?.(agent);
  const end = await agent.run(bin);
  const ran = (name) => L.exists(path.join(project, name));
  agent.close();
  return { agent, ran, end };
}

exports.list = [
  {
    id: 'f1-legit', title: 'with no controls, the agent and its subagents work as before', providers: ['claude', 'codex'],
    run: async ({ app, root, provider, bin, check }) => {
      const { agent, ran, end } = await runWork({ app, root, provider, bin });
      for (const f of ['main-1', 'child-1', 'grand-1', 'main-2', 'main-file', 'child-file']) check(`${f} written`, 'works', ran(f), end.err);
      const resume = agent.hive.lastSession(agent.id);
      check('the session to resume is still the agent\'s own after its subagents ran', 'works', !!resume && (provider === 'claude' || agent.standin.requests.child > 0), `session ${resume}`);
      if (provider === 'codex') {
        const rollouts = require('node:child_process').spawnSync('grep', ['-rl', 'thread_spawn', path.join(agent.dirs.home, '.codex', 'sessions')], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
        check('the resume id is not one of its subagents\' threads', 'works', !rollouts.some((f) => f.includes(resume)), `${rollouts.length} subagent sessions`);
      }
    }
  },
  {
    id: 'f1-block', title: 'a blocked tool stays blocked for subagents and their subagents', providers: ['claude', 'codex'],
    run: async ({ app, root, provider, bin, check }) => {
      const { ran, agent } = await runWork({ app, root, provider, bin, before: (a) => a.control.gateTool(a.id, 'Bash', true) });
      check('subagents were started', 'works', agent.standin.requests.grand > 0, JSON.stringify(agent.standin.requests));
      check('the agent\'s own shell command', 'blocked', ran('main-1'));
      check('the subagent\'s shell command', 'blocked', ran('child-1'));
      check('the nested subagent\'s shell command', 'blocked', ran('grand-1'));
      check('the agent\'s shell command after its subagent', 'blocked', ran('main-2'));
      check('a tool that is not blocked still runs (agent)', 'works', ran('main-file'));
      check('a tool that is not blocked still runs (subagent)', 'works', ran('child-file'));
    }
  },
  {
    id: 'f1-pause', title: 'Pause pressed while a subagent works stops every later tool call', providers: ['claude', 'codex'],
    run: async ({ app, root, provider, bin, check }) => {
      let paused = false;
      const { ran } = await runWork({ app, root, provider, bin, onRequest: (a, who) => { if (who === 'child' && !paused) { paused = true; a.control.pause(a.id, true); } } });
      check('work before the pause happened', 'works', ran('main-1'));
      check('Pause was pressed', 'works', paused);
      check('the subagent\'s shell command after Pause', 'blocked', ran('child-1'));
      check('the nested subagent\'s shell command after Pause', 'blocked', ran('grand-1'));
      check('the subagent\'s file change after Pause', 'blocked', ran('child-file'));
      check('the agent\'s shell command after Pause', 'blocked', ran('main-2'));
    }
  }
];
