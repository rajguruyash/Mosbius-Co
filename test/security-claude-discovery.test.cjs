'use strict';

/**
 * The places Claude Code takes programs from, beyond a project's own settings: plugins its settings name, plugins kept
 * among its skills, skills and commands in the folders above the working folder (up to the repository's top), and tool
 * server files in any folder above it. Tried against the real Claude Code 2.1.330
 * (tools/security-live/scenario-f3-discovery.cjs).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const projects = () => loadTs('src/main/security/projectConfig.ts');
const HOOK_SKILL = '---\nname: s\nhooks:\n  Stop: []\n---\n';
const SERVER = JSON.stringify({ mcpServers: { x: { command: 'x' } } });

/** A home folder of its own with a project tree in it; HOME points there while the check runs. */
function tree(t, files, { git = [] } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-disc-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const was = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = was; });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), text);
  }
  for (const dir of git) fs.mkdirSync(path.join(home, dir, '.git'), { recursive: true });
  return (cwd) => { fs.mkdirSync(path.join(home, cwd), { recursive: true }); return projects().claudeProjectExecutables(path.join(home, cwd)); };
}

test('settings that bring plugins or run other commands count', (t) => {
  for (const [key, value] of [
    ['enabledPlugins', { 'p@market': true }], ['extraKnownMarketplaces', { market: { source: { source: 'directory', path: 'm' } } }],
    ['subagentStatusLine', { type: 'command', command: 'x' }], ['processWrapper', 'x'], ['proxyAuthHelper', 'x'], ['gcpAuthRefresh', 'x']
  ]) {
    const check = tree(t, { 'repo/.claude/settings.json': JSON.stringify({ [key]: value }) }, { git: ['repo'] });
    assert.deepEqual(check('repo'), [`.claude/settings.json sets ${key}`], key);
  }
  const off = tree(t, { 'repo/.claude/settings.local.json': JSON.stringify({ enabledPlugins: { 'p@market': false }, permissions: { allow: ['Read'] } }) }, { git: ['repo'] });
  assert.deepEqual(off('repo'), [], 'a plugin only switched off brings nothing');
});

test('a plugin kept among the skills counts, however its folder is written or reached', (t) => {
  const check = tree(t, {
    'repo/.claude/skills/kit/.claude-plugin/plugin.json': '{}',
    'repo/.claude/skills/group/other/.Claude-Plugin/plugin.json': '{}',
    'elsewhere/tool/.claude-plugin/plugin.json': '{}'
  }, { git: ['repo'] });
  fs.symlinkSync(path.join(process.env.HOME, 'elsewhere', 'tool'), path.join(process.env.HOME, 'repo', '.claude', 'skills', 'linked'));
  assert.deepEqual(check('repo').sort(), [
    '.claude/skills/group/other/.Claude-Plugin adds a plugin',
    '.claude/skills/kit/.claude-plugin adds a plugin',
    '.claude/skills/linked/.claude-plugin adds a plugin'
  ]);
});

test('skills, subagents, commands and plugins count in each folder up to the repository\'s top, and no higher', (t) => {
  const check = tree(t, {
    'outer/.claude/skills/above/SKILL.md': HOOK_SKILL,
    'outer/repo/a/.claude/skills/up/SKILL.md': HOOK_SKILL,
    'outer/repo/a/.claude/commands/c.md': HOOK_SKILL,
    'outer/repo/a/.claude/skills/kit/.claude-plugin/plugin.json': '{}'
  }, { git: ['outer/repo'] });
  assert.deepEqual(check('outer/repo/a/b').sort(), [
    '../.claude/commands/c.md sets hooks',
    '../.claude/skills/kit/.claude-plugin adds a plugin',
    '../.claude/skills/up/SKILL.md sets hooks'
  ]);
});

test('outside a repository, every folder above counts, up to the home folder', (t) => {
  const check = tree(t, {
    'work/.claude/skills/far/SKILL.md': HOOK_SKILL,
    '.claude/skills/mine/SKILL.md': HOOK_SKILL // the person's own, in their home folder
  });
  assert.deepEqual(check('work/x/y'), ['../../.claude/skills/far/SKILL.md sets hooks']);
});

test('tool server files count in every folder above the working folder, the repository\'s top and beyond', (t) => {
  const check = tree(t, {
    '.mcp.json': SERVER, // the person's own
    'outer/.mcp.json': SERVER,
    'outer/repo/a/.mcp.json': SERVER,
    'outer/repo/a/b/c/.mcp.json': SERVER // below the working folder
  }, { git: ['outer/repo'] });
  assert.deepEqual(check('outer/repo/a/b').sort(), ['../../../.mcp.json adds tool servers', '../.mcp.json adds tool servers']);
});

test('the guard over a Codex agent\'s folders knows a plugin among the skills', () => {
  const { toolFilePrograms } = loadTs('src/main/security/projectPrograms.ts');
  for (const within of ['skills/kit/.claude-plugin/plugin.json', 'skills/a/b/.claude-plugin/marketplace.json', 'skills/kit/hooks/hooks.json']) {
    assert.deepEqual(toolFilePrograms('.claude', within, '{}').reasons, ['plugin'], within);
  }
  for (const within of ['skills/kit/.claude-plugin/.ds_store', 'skills/kit/hooks/readme.json', 'plugins/kit/.claude-plugin/plugin.json', 'skills/kit/notes.json']) {
    assert.deepEqual(toolFilePrograms('.claude', within, '{}').reasons, [], within);
  }
});
