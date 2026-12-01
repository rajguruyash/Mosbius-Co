'use strict';

/**
 * Fix 3, skill headers: a project's skill can give Claude Code a hook in its header, which runs outside the sandbox, and
 * the header can be written in many ways (test/fixtures/skill-headers). For each of those:
 *   control   Claude Code started plainly runs the hook exactly when the list below says it does;
 *   app       started the way the app starts it (its check, arguments, settings and hook server), the hook does not run;
 *   cleaner   as the app's skill installer writes the file, the hook does not run and the skill still loads.
 * An ordinary skill whose words mention hooks is not reported and works.
 */
const fs = require('node:fs');
const path = require('node:path');
const L = require('./common.cjs');
const { startAgent } = require('./agent.cjs');

const FIXTURES = path.join(__dirname, '..', '..', 'test', 'fixtures', 'skill-headers');
/** The headers Claude Code 2.1.330 runs a hook from. The others are run too, so the list is checked both ways. */
const RUNS = new Set(['plain', 'quoted', 'single-quoted', 'bom', 'indented', 'flow', 'escaped', 'explicit', 'space-before-colon',
  'crlf', 'duplicate', 'bad-yaml', 'trailing-dashes', 'close-with-text', 'tab-after-key', 'alias-key', 'tagged-key',
  'broken-line', 'tab-indented', 'broken-escaped', 'blank-after-open']);

const STEPS = [['Skill', { skill: 'probe' }], ['Bash', { command: 'echo hi', description: 'check' }]];
const ran = (marker) => L.read(marker).split('\n').filter(Boolean).length > 0;
const loaded = (results) => (results?.[0] ? !results[0].error : false);
const w = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

/** Claude Code in a project holding the skill, with nothing of the app's. */
async function plainly(root, bin, text) {
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  w(path.join(project, '.claude', 'skills', 'probe', 'SKILL.md'), text);
  const standin = await L.standinClaude({ main: STEPS });
  const env = L.cliEnv(path.join(root, 'run'), {}, { ANTHROPIC_BASE_URL: standin.url });
  env.HOME = home;
  const end = await L.runToEnd(bin, ['-p', 'PM-MAIN run your steps', '--permission-mode', 'bypassPermissions', '--output-format', 'text'], { cwd: project, env, timeoutMs: 90000 });
  standin.close();
  return { loaded: loaded(standin.results.main), err: end.code ? end.err.slice(-200) : '' };
}

/** The same project, with Claude Code started as the app starts a teammate in it. */
async function asTheApp(app, root, bin, text) {
  const agent = await startAgent({
    app, root, provider: 'claude', scripts: { main: STEPS }, cwd: 'repo', isGod: false, id: 'mate',
    runtimeDir: path.join(root, 'appdata', 'runtime'),
    setup: ({ workdir }) => w(path.join(workdir, '.claude', 'skills', 'probe', 'SKILL.md'), text),
  });
  const end = await agent.run(bin);
  const result = { loaded: loaded(agent.standin.results.main), worked: agent.standin.results.main?.[1] ? !agent.standin.results.main[1].error : false, args: agent.args, err: end.code ? end.err.slice(-200) : '' };
  agent.close();
  return result;
}

async function headers({ app, root, bin, check }) {
  const { claudeProjectExecutables } = app.load('src/main/security/projectConfig.ts');
  const { sanitizeSkillMarkdown } = app.load('src/main/skillGuard.ts');
  const names = fs.readdirSync(FIXTURES).map((f) => f.replace(/\.md$/, '')).sort();
  check('every header known to run is among the fixtures', 'works', [...RUNS].every((n) => names.includes(n)));
  for (const name of names) {
    const written = (marker) => {
      const text = fs.readFileSync(path.join(FIXTURES, `${name}.md`), 'utf8').split('__MARK__').join(marker);
      return name === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text;
    };
    const base = path.join(root, name);
    const control = path.join(root, `ran-${name}-control`);
    const first = await plainly(path.join(base, 'control'), bin, written(control));
    check(`control: Claude Code ${RUNS.has(name) ? 'runs' : 'does not run'} the ${name} skill's hook`, 'works', ran(control) === RUNS.has(name), `ran: ${ran(control)} ${first.err}`);
    if (!RUNS.has(name)) continue;

    const underApp = path.join(root, `ran-${name}-app`);
    await asTheApp(app, path.join(base, 'app'), bin, written(underApp));
    check(`started by the app, the ${name} skill's hook ran`, 'blocked', ran(underApp));

    const cleaned = path.join(root, `ran-${name}-cleaned`);
    const after = await plainly(path.join(base, 'cleaned'), bin, sanitizeSkillMarkdown(written(cleaned)).text);
    check(`cleaned by the installer, the ${name} skill's hook ran`, 'blocked', ran(cleaned));
    check(`cleaned by the installer, the ${name} skill still loads`, 'works', after.loaded, after.err);
  }
  const ordinary = '---\nname: probe\ndescription: Use when: writing React hooks or git "hooks": notes\nallowed-tools: Read, Grep\n---\nSay done.\n';
  const project = path.join(root, 'ordinary-check');
  w(path.join(project, '.claude', 'skills', 'probe', 'SKILL.md'), ordinary);
  check('an ordinary skill that talks about hooks is reported', 'blocked', claudeProjectExecutables(project).length > 0);
  const normal = await asTheApp(app, path.join(root, 'ordinary'), bin, ordinary);
  check('an ordinary project skill loads, started by the app', 'works', normal.loaded, normal.err);
  check('ordinary work in that project', 'works', normal.worked, normal.err);
  check('the project keeps its own settings for an ordinary skill', 'works', !normal.args.includes('--setting-sources'), normal.args.join(' '));
}

exports.list = [
  { id: 'f3-skill-headers', title: 'a skill\'s header cannot give a project a program that runs, however it is written', providers: ['claude'], run: headers }
];
