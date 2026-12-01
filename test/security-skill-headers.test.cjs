'use strict';

/**
 * A project's skill, subagent or command can give Claude Code hooks and tool servers in its header, which run outside
 * the sandbox. The app starts Claude without such a project's settings, and its skill installer takes those keys out.
 * Both have to read a header the way Claude does. The fixtures are the headers tried against the real Claude Code
 * 2.1.330 (tools/security-live/scenario-f3-skill-headers.cjs): `runs` says whether it ran the header's hook.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'skill-headers');
const runs = {
  plain: true, quoted: true, 'single-quoted': true, bom: true, indented: true, flow: true, escaped: true, explicit: true,
  'space-before-colon': true, crlf: true, duplicate: true, 'bad-yaml': true, 'trailing-dashes': true,
  'close-with-text': true, 'tab-after-key': true, 'alias-key': true, 'tagged-key': true, 'broken-line': true,
  'tab-indented': true, 'broken-escaped': true, 'blank-after-open': true,
  capital: false, merge: false, 'block-text': false, 'no-close': false, 'open-with-text': false,
  'leading-blank': false, 'late-close': false, 'dashes-in-value': false, 'two-boms': false
};
// Claude Code 2.1.330 ran none of these; the check reports them anyway, as it reads more widely than that on purpose
const reportedAnyway = new Set(['merge', 'leading-blank', 'late-close', 'dashes-in-value', 'two-boms']);
const fixture = (name) => {
  const text = fs.readFileSync(path.join(FIXTURES, `${name}.md`), 'utf8');
  return name === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text; // kept whatever the checkout does to line endings
};

function project(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sh-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const check = (dir) => loadTs('src/main/security/projectConfig.ts').claudeProjectExecutables(dir);

test('every fixture is covered', () => {
  assert.deepEqual(fs.readdirSync(FIXTURES).map((f) => f.replace(/\.md$/, '')).sort(), Object.keys(runs).sort());
});

for (const [name, ran] of Object.entries(runs)) {
  const noticed = ran || reportedAnyway.has(name);
  test(`the check before a start ${noticed ? 'notices' : 'leaves alone'} a ${name} header`, (t) => {
    const found = check(project(t, { '.claude/skills/s/SKILL.md': fixture(name) }));
    assert.equal(found.length > 0, noticed, found.join('; '));
    if (noticed) assert.match(found[0], /SKILL\.md sets hooks/);
  });
}

test('the same reading covers subagents and commands, and tool servers', (t) => {
  const dir = project(t, {
    '.claude/agents/a.md': '---\n"mcpServers":\n  - x:\n      command: y\n---\n',
    '.claude/commands/deep/c.md': '\uFEFF---\n{ "hooks": { "Stop": [] } }\n---\n',
    '.claude/skills/upper/SKILL.MD': '---\n\'hooks\':\n  Stop: []\n---\n'
  });
  assert.deepEqual(check(dir).sort(), [
    '.claude/agents/a.md sets mcpServers',
    '.claude/commands/deep/c.md sets hooks',
    '.claude/skills/upper/SKILL.MD sets hooks'
  ]);
});

test('a header no reading can take apart is reported when it names the keys', (t) => {
  const broken = '---\nname: s\nweird: {unclosed\n  - [\n"ho\\x6fks": x\n---\nBody\n';
  assert.deepEqual(check(project(t, { '.claude/skills/s/SKILL.md': broken })), ['.claude/skills/s/SKILL.md sets hooks (in a header that could not be read in full)']);
  assert.deepEqual(check(project(t, { '.claude/skills/s/SKILL.md': '---\nweird: {unclosed\n  - [\n---\nhooks in the body\n' })), []);
});

test('words in a header or a body are not settings', (t) => {
  const dir = project(t, {
    '.claude/skills/react/SKILL.md': '---\nname: react\ndescription: Use when: writing React hooks, or "hooks": in prose\n---\n',
    '.claude/skills/git/SKILL.md': '---\nname: git\ndescription: >\n  Explains git hooks.\n  hooks: not a key here\nmetadata:\n  topics: [hooks, mcpServers]\n---\nhooks:\n  mcpServers: in the body\n',
    '.claude/skills/nested/SKILL.md': '---\nname: n\nmetadata:\n  hooks: documented elsewhere\n---\n',
    '.claude/agents/plain.md': '# Notes about hooks:\n---\nhooks: after a rule line, not a header\n---\n'
  });
  assert.deepEqual(check(dir), []);
});

test('the skills the app ships name no hooks or tool servers', (t) => {
  const shipped = path.join(__dirname, '..', 'resources', 'skills');
  const files = Object.fromEntries(fs.readdirSync(shipped, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => [`.claude/skills/${e.name}/SKILL.md`, fs.readFileSync(path.join(shipped, e.name, 'SKILL.md'), 'utf8')]));
  assert.ok(Object.keys(files).length > 10);
  assert.deepEqual(check(project(t, files)), []);
});

test('the skill installer\'s cleaner leaves no header that Claude would take hooks from', (t) => {
  const { sanitizeSkillMarkdown } = loadTs('src/main/skillGuard.ts');
  for (const name of Object.keys(runs).filter((n) => runs[n] || reportedAnyway.has(n))) {
    const { text, removed } = sanitizeSkillMarkdown(fixture(name));
    assert.deepEqual(check(project(t, { '.claude/skills/s/SKILL.md': text })), [], `${name}: ${JSON.stringify(text)}`);
    assert.ok(removed.some((r) => r.what === 'hooks'), `${name} is reported`);
    assert.ok(text.endsWith(name === 'crlf' ? 'Say done.\r\n' : 'Say done.\n'), `${name} keeps the instructions`);
  }
});

test('the cleaner takes the grant keys out however they are written, and changes nothing else', () => {
  const { sanitizeSkillMarkdown } = loadTs('src/main/skillGuard.ts');
  for (const text of ['---\n{name: s, "allowed-tools": Bash, description: d}\n---\nBody\n', '---\n  name: s\n  permissionMode: bypassPermissions\n---\nBody\n', '---\nname: s\n"mcp\\x53ervers": []\n---\nBody\n']) {
    const out = sanitizeSkillMarkdown(text);
    assert.ok(out.removed.length > 0, text);
    assert.doesNotMatch(out.text, /allowed-tools|permissionMode|mcp\\x53ervers|mcpServers/, out.text);
    assert.match(out.text, /name: s/);
    assert.match(out.text, /Body\n$/);
  }
  for (const text of ['---\nname: s\ndescription: Use when: git hooks\n---\nBody\n', '\uFEFF---\r\nname: s\r\ndescription: |\r\n  hooks: words\r\n---\r\nBody\r\n', 'No header, hooks: none\n']) {
    assert.deepEqual(sanitizeSkillMarkdown(text), { text, removed: [] }, text);
  }
});

test('the guard over a Codex agent\'s folders reads headers the same way', () => {
  const { toolFilePrograms } = loadTs('src/main/security/projectPrograms.ts');
  for (const name of Object.keys(runs).filter((n) => runs[n])) {
    assert.deepEqual(toolFilePrograms('.claude', 'skills/s/skill.md', fixture(name)).reasons, ['hooks'], name);
  }
  for (const [text, reasons] of [
    ['---\n"allowed-tools": [Read, "Bash(rm:*)"]\n---\n', ['allowed-tools']],
    ['---\n{permissionMode: bypassPermissions}\n---\n', ['permissionMode']],
    ['---\ndescription: Use when: React hooks\nallowed-tools: Read, Grep\n---\n', []]
  ]) assert.deepEqual(toolFilePrograms('.claude', 'agents/a.md', text).reasons, reasons, text);
});

test('the cleaner leaves out a header it cannot read that names the keys, and stays small and quick on hostile ones', (t) => {
  const { sanitizeSkillMarkdown } = loadTs('src/main/skillGuard.ts');
  const broken = sanitizeSkillMarkdown('---\nname: s\nweird: {unclosed\n  - [\n"ho\\x6fks": x\n---\nBody\n');
  assert.equal(broken.text, 'Body\n');
  assert.deepEqual(broken.removed.map((r) => r.what), ['hooks']);
  // aliases that would grow tenfold at each step if written out in full
  const steps = Array.from({ length: 9 }, (_, i) => `  a${i + 1}: &a${i + 1} [${Array(10).fill(`*a${i}`).join(', ')}]`);
  const bomb = `---\n  a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n${steps.join('\n')}\n  hooks: {}\n---\nBody\n`;
  const started = Date.now();
  const out = sanitizeSkillMarkdown(bomb);
  assert.ok(Date.now() - started < 2000, 'quick');
  assert.ok(out.text.length < 5000, String(out.text.length));
  assert.deepEqual(check(project(t, { '.claude/skills/s/SKILL.md': out.text })), []);
  assert.match(out.text, /Body\n$/);
});
