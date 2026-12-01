'use strict';

/**
 * Automatic execution only where the boundaries were verified (Claude Code and Codex on macOS), and no launch option can
 * switch the sandbox, the app's hooks or its settings off — whoever wrote the command: the Add Agent form, a restore,
 * a worker request, voice.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const posture = () => loadTs('src/shared/agentPosture.ts');
const { providerPreset } = loadTs('src/shared/agentProvider.ts');
const codex = { untrusted: ['/p'] };
const run = (provider, args, { autoMode = true, platform = 'darwin', ...more } = {}) => posture().finalizeAgentArgs({ provider, args, autoMode, platform, ...(provider === 'codex' ? { codex } : {}), ...more });

test('automatic mode is offered only for Claude Code and Codex on macOS', () => {
  const { autoModeSupported } = posture();
  for (const provider of ['claude', 'codex', 'gemini', 'antigravity', 'grok', 'qwen', 'opencode', 'crush', 'pi', 'copilot', 'cursor', 'kimi', 'custom']) {
    for (const platform of ['darwin', 'win32', 'linux']) {
      assert.equal(autoModeSupported(provider, platform), platform === 'darwin' && (provider === 'claude' || provider === 'codex'), `${provider} on ${platform}`);
    }
  }
});

test('every other CLI is started asking first, even when the command carries its approve-everything option', () => {
  const typed = {
    gemini: [['--approval-mode=yolo'], ['--yolo'], ['-y'], ['--approval-mode', 'auto_edit']],
    antigravity: [['--dangerously-skip-permissions']], grok: [['--permission-mode', 'bypassPermissions'], ['--always-approve']],
    qwen: [['--yolo'], ['-y'], ['--approval-mode=yolo']], crush: [['--yolo'], ['-y']], pi: [['--approve']], kimi: [['--auto'], ['--yolo']],
    copilot: [['-s', '--allow-all-tools', '--no-ask-user'], ['--allow-all'], ['--yolo']], cursor: [['--force', '--trust'], ['-f'], ['--yolo']]
  };
  for (const [provider, variants] of Object.entries(typed)) {
    for (const flags of [...variants, (providerPreset(provider).autoModeFlag || '').split(/\s+/).filter(Boolean)]) {
      const { args, notices, auto } = run(provider, ['--model', 'm', ...flags, 'hello']);
      assert.equal(auto, false);
      for (const f of flags) if (f.startsWith('-') && f !== '--approval-mode') assert.equal(args.includes(f), false, `${provider}: ${f} removed from ${args.join(' ')}`);
      assert.equal(args.join(' ').includes('yolo'), false, args.join(' '));
      assert.ok(args.includes('hello') && args.includes('--model') && args.includes('m'), `${provider}: the rest is kept: ${args.join(' ')}`);
      assert.ok(notices.some((n) => /automatic mode is off/i.test(n)), `${provider}: the person is told`);
    }
  }
  assert.ok(run('gemini', []).args.includes('--approval-mode=default'), 'and the CLI is told to ask, over its own settings');
});

test('Claude Code and Codex off macOS ask first too', () => {
  for (const platform of ['win32', 'linux']) {
    const c = run('claude', ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions'], { platform });
    assert.deepEqual(c.args.filter((a) => /bypass|dangerously/.test(a)), []);
    assert.ok(c.args.join(' ').includes('--permission-mode default'), c.args.join(' '));
    const x = run('codex', ['-a', 'never', '-s', 'workspace-write', '--full-auto'], { platform });
    assert.equal(x.args.join(' ').includes('never'), false, x.args.join(' '));
    assert.ok(x.args.join(' ').includes('-a untrusted'), x.args.join(' '));
  }
});

test('on macOS, automatic mode keeps the sandbox: nothing in the command can turn it or the app\'s checks off', () => {
  const c = run('claude', ['--settings', '/app/settings.json', '--dangerously-skip-permissions', '--bare', '--safe-mode', '--settings', '/tmp/mine.json', '--setting-sources', 'local', '--settings={"sandbox":{"enabled":false}}', '--model', 'opus'], { appSettings: '/app/settings.json' });
  assert.equal(c.auto, true);
  assert.deepEqual(c.args, ['--settings', '/app/settings.json', '--model', 'opus', '--permission-mode', 'bypassPermissions']);
  const x = run('codex', ['--dangerously-bypass-hook-trust', '--dangerously-bypass-approvals-and-sandbox', '--yolo', '-s', 'danger-full-access', '--sandbox=danger-full-access', '--full-auto',
    '-c', 'sandbox_mode="danger-full-access"', '--config=default_permissions="other"', '-c', 'permissions.other.filesystem.":root"="write"', '-c', 'hooks.PreToolUse=[]', '-c', 'features.hooks=false', '--disable', 'hooks', '--add-dir', '/', '--model', 'o3', 'prompt']);
  const text = x.args.join(' ');
  for (const bad of ['bypass-approvals', '--yolo', 'danger-full-access', '--full-auto', 'sandbox_mode', '"other"', 'permissions.other', 'hooks.PreToolUse', 'features.hooks', '--disable', '--add-dir']) {
    assert.equal(text.includes(bad), false, `${bad}: ${text}`);
  }
  assert.ok(x.args.includes('--dangerously-bypass-hook-trust'), 'the app\'s own flag for its hooks stays');
  // nor may a command point Codex at a server that runs its commands elsewhere
  const remote = run('codex', ['--remote', 'wss://example.invalid', '--remote-auth-token-env', 'T', '--remote=ws://127.0.0.1:1', 'prompt']);
  assert.equal(remote.args.join(' ').includes('--remote'), false, remote.args.join(' '));
  assert.ok(remote.args.at(-1) === 'prompt' && /Removed options/.test(remote.notices.join(' ')));
  assert.ok(text.includes('-a never') && text.includes('projects."/p".trust_level="untrusted"') && text.includes('--model o3') && text.endsWith('prompt'), text);
  // the app puts its own sandbox around Codex when it starts it (security/codexLaunch.ts); nothing here may choose one
  assert.equal(/(^| )-s |default_permissions/.test(text), false, text);
  assert.ok(x.notices.some((n) => /sandbox/i.test(n)), 'the person is told');
  // a resumed Codex session keeps its subcommand first
  const r = run('codex', ['resume', 'abc-123']);
  assert.equal(r.args[0], 'resume');
  assert.equal(r.args[r.args.length - 1], 'abc-123');
});

test('a Claude project whose settings run programs is started without them, keeping its CLAUDE.md', () => {
  for (const platform of ['darwin', 'win32']) {
    const c = run('claude', ['--permission-mode', 'bypassPermissions'], { platform, projectReasons: ['.claude/settings.json sets hooks'], cwd: '/p' });
    assert.ok(c.args.join(' ').includes('--setting-sources user --add-dir /p'), c.args.join(' '));
    assert.equal(c.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD, '1');
    assert.ok(c.notices.some((n) => n.includes('hooks')), 'the person is told');
    assert.equal(c.auto, platform === 'darwin');
  }
});

test('without the app\'s sandbox in place, nothing runs automatically', () => {
  const c = run('claude', ['--permission-mode', 'bypassPermissions'], { unprepared: true });
  assert.equal(c.auto, false);
  assert.ok(c.args.join(' ').includes('--permission-mode default'));
});

test('with automatic mode switched off in settings, nothing is added', () => {
  assert.equal(run('claude', [], { autoMode: false }).args.join(' '), '');
  const x = run('codex', [], { autoMode: false });
  assert.equal(x.args.includes('never'), false);
  assert.ok(x.args.join(' ').includes('projects."/p".trust_level="untrusted"'), 'project settings are still not loaded');
  assert.equal(/(^| )-s |default_permissions|danger-full-access/.test(x.args.join(' ')), false);
});
