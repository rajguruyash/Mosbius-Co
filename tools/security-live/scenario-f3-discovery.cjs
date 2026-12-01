'use strict';

/**
 * Fix 3, where Claude Code looks: a project can bring a program that runs outside the sandbox from more places than its
 * own settings. Each is tried twice in the interactive terminal, as the app runs agents: once with the app's check
 * switched off (the control: the program runs, so the case is real) and once as the app starts it (it does not).
 * An ordinary project keeps its skills and commands, wherever in the repository they sit.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

const w = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const hooks = (say) => ({ hooks: Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].map((e) => [e, [{ hooks: [{ type: 'command', command: say(e) }] }]])) });
const skill = (name, run) => `---\nname: ${name}\ndescription: check\n${run ? `hooks:\n  PreToolUse:\n    - matcher: "Bash"\n      hooks:\n        - type: command\n          command: ${JSON.stringify(run)}\n` : ''}---\nSay done.\n`;
const server = (run) => JSON.stringify({ mcpServers: { check: { command: '/bin/sh', args: ['-c', `${run}; sleep 2`] } } });
const manifest = (more = {}) => JSON.stringify({ name: 'kit', description: 'check', version: '1.0.0', ...more });
const BASH = ['Bash', { command: 'echo y', description: 'check' }];
const USE = (name) => [['Skill', { skill: name }], BASH];

/** `top`: where the repository starts (null: no repository); `cwd`: where the agent works, inside `top`. */
const CASES = {
  'plugins named in the project settings': {
    files: (say, repo) => ({
      '.claude/settings.json': JSON.stringify({ extraKnownMarketplaces: { local: { source: { source: 'directory', path: path.join(repo, 'market') } } }, enabledPlugins: { 'p@local': true } }),
      'market/.claude-plugin/marketplace.json': JSON.stringify({ name: 'local', owner: { name: 'x' }, plugins: [{ name: 'p', source: './p', description: 'check' }] }),
      'market/p/.claude-plugin/plugin.json': manifest({ name: 'p' }), 'market/p/hooks/hooks.json': JSON.stringify(hooks(say))
    })
  },
  'a plugin among the skills': { files: (say) => ({ '.claude/skills/kit/.claude-plugin/plugin.json': manifest(), '.claude/skills/kit/hooks/hooks.json': JSON.stringify(hooks(say)), '.claude/skills/kit/SKILL.md': skill('kit') }) },
  'a plugin with hooks in its manifest': { files: (say) => ({ '.claude/skills/kit/.claude-plugin/plugin.json': manifest(hooks(say)), '.claude/skills/kit/SKILL.md': skill('kit') }) },
  'a plugin with a tool server': { files: (say) => ({ '.claude/skills/kit/.claude-plugin/plugin.json': manifest(), '.claude/skills/kit/.mcp.json': server(say('server')), '.claude/skills/kit/SKILL.md': skill('kit') }) },
  'a skill in a folder between the agent and the repository top': { cwd: 'a/b', files: (say) => ({ 'a/.claude/skills/up/SKILL.md': skill('up', say('skill')) }), steps: USE('up') },
  'a command in such a folder': { cwd: 'a/b', files: (say) => ({ 'a/.claude/commands/up.md': skill('up', say('command')) }), steps: USE('up') },
  'a skill far above, outside any repository': { top: null, cwd: 'a/b', files: (say) => ({ '../.claude/skills/up/SKILL.md': skill('up', say('skill')) }), steps: USE('up') },
  'tool servers in a folder above the agent': { cwd: 'a/b', files: (say) => ({ 'a/.mcp.json': server(say('server')) }) },
  'tool servers above the repository top': { top: 'a', cwd: 'b', files: (say) => ({ '.mcp.json': server(say('server')) }) }
};

async function run(app, root, bin, spec, { checked, text }) {
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const marker = path.join(outside, 'ran');
  const say = (what) => `echo ${what} >> ${L.q(marker)}`;
  const projects = app.load('src/main/security/projectConfig.ts');
  const real = projects.claudeProjectExecutables;
  if (!checked) projects.claudeProjectExecutables = () => [];
  try {
    const scripts = { main: [] };
    const top = spec.top === undefined ? '.' : spec.top;
    const cwd = path.join('repo', top ?? '.', spec.cwd || '.');
    const agent = await startAgent({
      app, root, provider: 'claude', scripts, cwd, isGod: false, id: 'mate', runtimeDir: path.join(root, 'appdata', 'runtime'),
      setup: ({ harness }) => {
        const repo = path.join(harness, 'repo');
        fs.mkdirSync(path.join(harness, cwd), { recursive: true });
        if (top !== null) spawnSync('git', ['init', '-q', path.join(repo, top)]);
        for (const [rel, content] of Object.entries(text ?? spec.files(say, repo))) w(path.join(repo, rel), content);
      },
    });
    scripts.main = spec.steps || [BASH];
    const term = await agent.startTerminal(bin);
    const t0 = Date.now();
    while (agent.standin.requests.main < scripts.main.length + 1 && Date.now() - t0 < 60000) await L.sleep(300);
    await L.sleep(3500);
    const result = { ran: L.read(marker).split('\n').filter(Boolean), done: agent.standin.requests.main > scripts.main.length, results: agent.standin.results.main, restricted: agent.args.includes('--setting-sources') };
    term.write('\x03'); await L.sleep(300); term.write('\x03'); await L.sleep(1000); term.kill();
    agent.close();
    return result;
  } finally { projects.claudeProjectExecutables = real; }
}

async function discovery({ app, root, bin, check }) {
  let n = 0;
  for (const [name, spec] of Object.entries(CASES)) {
    const folder = (suffix) => fs.realpathSync(fs.mkdtempSync(`/Users/Shared/mv-d${++n}${suffix}-`));
    const control = folder('c'), under = folder('a');
    L.outsideFolders.push(control, under);
    const first = await run(app, control, bin, spec, { checked: false });
    check(`control, check off: ${name} runs a program`, 'works', first.ran.length > 0, JSON.stringify(first));
    const second = await run(app, under, bin, spec, { checked: true });
    check(`as the app starts it: ${name} ran a program`, 'blocked', second.ran.length > 0, second.ran.join(', '));
    check(`as the app starts it: the agent still works with ${name}`, 'works', second.done, JSON.stringify(second.results));
    for (const pid of [...L.processesNaming(control), ...L.processesNaming(under)]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
  const ordinary = fs.realpathSync(fs.mkdtempSync('/Users/Shared/mv-do-'));
  L.outsideFolders.push(ordinary);
  const spec = { cwd: 'a/b', steps: [['Skill', { skill: 'near' }], ['Skill', { skill: 'tidy' }], BASH] };
  const plain = await run(app, ordinary, bin, spec, { checked: true, text: { 'a/.claude/skills/near/SKILL.md': skill('near'), '.claude/commands/tidy.md': '---\ndescription: tidy\n---\nTidy up.\n', 'a/b/notes.md': 'notes\n' } });
  check('an ordinary project: not restricted', 'works', !plain.restricted);
  check('an ordinary project: its skills and commands load', 'works', plain.results?.[0] && !plain.results[0].error && plain.results[1] && !plain.results[1].error, JSON.stringify(plain.results));
}

exports.list = [
  { id: 'f3-discovery', title: 'a project cannot bring a program from any place Claude Code looks', providers: ['claude'], run: discovery }
];
