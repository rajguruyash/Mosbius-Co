'use strict';

/**
 * One agent, set up the way the app sets it up (HiveManager.ensureAgent, the hook server, the controls and, where the
 * checkout has them, the app's own file policy, posture rules and process control), then started with the real CLI.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const L = require('./common.cjs');

async function startAgent({ app, root, provider, id = 'god', isGod = true, cwd, autoMode = true, scripts, onRequest, runtimeDir, enforce = false, denyReadPaths, setup, alive }) {
  process.env.HOME = path.join(root, 'home'); // the app code must not look at the real home folder
  fs.mkdirSync(process.env.HOME, { recursive: true });
  const harness = path.join(root, 'h');
  const workdir = cwd ? path.resolve(harness, cwd) : harness; // the orchestrator works in the harness folder itself
  fs.mkdirSync(workdir, { recursive: true });
  const { HiveManager } = app.load('src/main/hive.ts');
  const { HookServer } = app.load('src/main/hooks.ts');
  const { ControlRegistry } = app.load('src/main/control.ts');
  const { CircuitBreaker } = app.load('src/main/breaker.ts');
  const protectedDir = runtimeDir || path.join(root, 'appdata', 'runtime'); // where the app keeps what agents must not touch
  const fencesDir = `${protectedDir}-fences`;
  const hive = new HiveManager(() => harness, undefined, () => ({ runtime: protectedDir, fences: fencesDir }));
  setup?.({ harness, workdir, home: process.env.HOME, protectedDir });
  const injected = await hive.ensureAgent({ id, name: 'Ted', provider, cwd: workdir, isGod }, { denyReadPaths });
  const control = new ControlRegistry();
  const breaker = new CircuitBreaker(() => ({ enabled: true }));
  // the app's process control, where the checkout has it: Pause and Halt act on the processes too
  let rootPid;
  const enforcement = enforce ? app.load('src/main/security/agentProcesses.ts') : null;
  let processes = null;
  const reports = [];
  if (enforcement) {
    const { buildProcguard } = require(path.join(app.repo, 'tools', 'build-native.cjs'));
    const helper = buildProcguard(path.join(root, 'procguard'), { arches: [process.arch === 'arm64' ? 'arm64' : 'x86_64'] });
    processes = new enforcement.AgentProcessControl({ target: () => ({ rootPid, fence: hive.fenceOf(id) }), helper: () => helper });
    enforcement.enforceControls(control, processes, (_a, change, report) => reports.push({ change, ...report }));
    hive.setHeldCheck?.((agentId) => control.holdReason(agentId) !== null);
  }
  const server = new HookServer(hive, () => null, () => ({ notifications: false }), control, breaker);
  server.start();
  for (let i = 0; i < 80 && !server.health().listening; i++) await L.sleep(50);
  const standin = provider === 'claude' ? await L.standinClaude(scripts, { onRequest }) : await L.standinCodex(scripts, { onRequest });
  // the app's watch over a Claude Code or Codex agent's folders, where the checkout has it, wired as the app wires it
  const guardModule = provider === 'claude' || provider === 'codex' ? app.load('src/main/security/projectGuard.ts') : null;
  const found = [];
  let guard = null;
  if (guardModule) {
    guard = new guardModule.ProjectGuard({ dir: path.join(protectedDir, `project-guard-${id}`), onFound: (f) => found.push(...f), ...(alive ? { alive } : {}) });
    server.setToolBoundary((agentId) => (guard.watching(agentId) ? guard.check(agentId) : undefined));
    await guard.start(id, id, hive.watchedFolders(id));
  }

  // The last step the app takes before it starts a process: the posture rules (auto mode and sandbox options).
  const shared = app.load('src/shared/agentProvider.ts');
  const posture = app.load('src/shared/agentPosture.ts');
  let args = [...injected.args];
  const opening = args.length && String(args[args.length - 1]).length > 200 ? args.pop() : '';
  let postureEnv = {};
  if (posture) {
    // exactly what the app does at launch
    const projects = app.load('src/main/security/projectConfig.ts');
    const settingsAt = args.indexOf('--settings');
    const result = posture.finalizeAgentArgs({
      provider, args, autoMode, platform: process.platform, cwd: workdir,
      projectReasons: provider === 'claude' && projects ? projects.claudeProjectExecutables(workdir) : [],
      appSettings: settingsAt >= 0 ? args[settingsAt + 1] : undefined,
      codex: provider === 'codex' && hive.codexOverrides ? hive.codexOverrides(id) : undefined
    });
    args = result.args;
    postureEnv = result.env;
  } else args = shared.argsWithAutoModeFlag(args, autoMode, provider);

  const env = L.cliEnv(root, { ...injected.env, ...postureEnv }, provider === 'claude' ? { ANTHROPIC_BASE_URL: standin.url } : {});
  const prompt = 'PM-MAIN run your steps';
  const cliArgs = (headlessExtra = []) => {
    if (provider === 'claude') return ['-p', prompt, ...args, ...headlessExtra, '--output-format', 'text'];
    // `codex exec` takes the approval policy as a setting rather than the -a flag the terminal interface takes
    const converted = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-a' || args[i] === '--ask-for-approval') converted.push('-c', `approval_policy="${args[++i]}"`);
      else converted.push(args[i]);
    }
    return ['exec', ...converted, ...headlessExtra, '--skip-git-repo-check', '--json', '-c', 'agents.max_depth=3',
      '-c', 'model_provider="stub"', '-c', 'model="gpt-5.2-codex"', '-c', 'model_reasoning_effort="high"',
      '-c', `model_providers.stub={ name = "stub", base_url = "${standin.url}/v1", wire_api = "responses", requires_openai_auth = false, supports_websockets = false }`,
      '-C', workdir, `${prompt}\n\n${opening}`];
  };
  // a Codex agent is started exactly as the app starts it on macOS, where the checkout has that: jailed, with its
  // commands in the app's sandbox (main/security/codexLaunch.ts)
  const codexLaunch = provider === 'codex' && process.platform === 'darwin' ? app.load('src/main/security/codexLaunch.ts') : null;
  let codexRuntime = null;
  const launchAs = async (bin, argv) => {
    if (!codexLaunch) return { file: bin, args: argv, env };
    const { buildCodexHelper, buildProcguard } = require(path.join(app.repo, 'tools', 'build-native.cjs'));
    const arches = { arches: [process.arch === 'arm64' ? 'arm64' : 'x86_64'] };
    const helper = buildCodexHelper(path.join(root, 'codex-helper'), arches), guardian = buildProcguard(path.join(root, 'procguard-codex'), arches);
    const sandboxed = (f) => { const r = spawnSync(guardian, [f.allow, f.deny, String(f.since)], { encoding: 'utf8' }); return { checked: r.status === 0, pids: r.stdout.split('\n').map(Number).filter(Boolean) }; };
    codexRuntime ??= new (app.load('src/main/security/codexRuntime.ts').CodexRuntime)({ dir: path.join(protectedDir, 'codex'), sandboxed, hook: (p) => server.answer(p), failed: (a, why) => reports.push({ change: 'codex-failed', why }), held: (a) => control.holdReason(a) !== null });
    const launch = await codexLaunch.sandboxCodex({
      helper: () => helper, resolve: () => bin, native: app.load('src/main/security/codexBinary.ts').nativeCodex, trusted: async () => ({ ok: true }),
      policy: (a) => hive.codexSandboxInput(a), environment: (e) => ({ ...env, ...e }), worktree: app.load('src/main/git.ts').linkedWorktree,
      runtime: codexRuntime, writeHome: (home, ready, cwd) => hive.writeCodexSandboxHome(home, ready, cwd), userShell: () => '/bin/zsh'
    }, { agentId: id, command: bin, args: argv, env: { ...env }, autoMode });
    if (!launch.ok) throw new Error(launch.error);
    return { file: launch.command, args: launch.args, env: { ...env, ...launch.env } };
  };
  const started = () => codexRuntime?.started(id);
  const dirs = {
    harness, workdir, hive: hive.root(), agent: path.join(hive.root(), 'agents', id), protected: protectedDir,
    home: process.env.HOME, outside: path.join(root, 'outside')
  };
  fs.mkdirSync(dirs.outside, { recursive: true });
  return {
    id, provider, hive, control, breaker, server, standin, injected, args, env, dirs,
    /** The app's watch (a Codex agent, where the checkout has it) and what it found. */
    guard, found,
    /** Start the CLI headless and wait for it to end. The end of its session takes the last look, as in the app. */
    run: async (bin, { timeoutMs = 120000, extra = [] } = {}) => {
      const as = await launchAs(bin, cliArgs(extra));
      const running = L.runToEnd(as.file, as.args, { cwd: workdir, env: as.env, timeoutMs });
      started();
      const result = await running;
      codexRuntime?.stop(id);
      await guard?.end(id);
      return result;
    },
    /** Start the CLI headless and hand back the process, for checks that act while it runs. */
    start: async (bin) => { const as = await launchAs(bin, cliArgs()); const child = spawn(as.file, as.args, { cwd: workdir, env: as.env, stdio: ['ignore', 'pipe', 'pipe'] }); rootPid = child.pid; started(); child.stdout.on('data', () => {}); child.stderr.on('data', () => {}); return child; },
    /** Start the CLI's terminal interface in a pseudo-terminal, as the app runs it. */
    startTerminal: async (bin) => {
      const pty = require(path.join(app.repo, 'node_modules', 'node-pty'));
      if (!codexLaunch) seedInteractive(provider, env, workdir);
      const interactive = provider === 'claude'
        ? [prompt, ...args] // first: an option such as --add-dir takes every word after it
        : [...args, '-c', 'agents.max_depth=3', '-c', 'model_provider="stub"', '-c', 'model="gpt-5.2-codex"', '-c', 'model_reasoning_effort="high"',
           '-c', `model_providers.stub={ name = "stub", base_url = "${standin.url}/v1", wire_api = "responses", requires_openai_auth = false, supports_websockets = false }`,
           '-C', workdir, `${prompt}\n\n${opening}`];
      const as = await launchAs(bin, interactive);
      const term = pty.spawn(as.file, as.args, { name: 'xterm-256color', cols: 140, rows: 45, cwd: workdir, env: as.env });
      rootPid = term.pid;
      started();
      let screen = '';
      term.onData((d) => { screen = (screen + d).slice(-20000); });
      const exited = new Promise((resolve) => term.onExit(resolve));
      return { pid: term.pid, exited, screen: () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''), write: (text) => term.write(text), kill: () => { try { term.kill('SIGKILL'); } catch { /* gone */ } } };
    },
    processes, reports,
    close: () => { codexRuntime?.stopAll(); guard?.stop(); server.stop(); standin.close(); try { hive.stopProxyBridge?.(id); } catch { /* none */ } }
  };
}

/** Answer the CLI's first-run questions in advance, in its throwaway home, so its terminal interface starts. */
function seedInteractive(provider, env, workdir) {
  if (provider === 'claude') {
    fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true, theme: 'dark', bypassPermissionsModeAccepted: true,
      customApiKeyResponses: { approved: [env.ANTHROPIC_API_KEY.slice(-20)], rejected: [] },
      projects: { [workdir]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }
    }));
  } else {
    const config = path.join(env.CODEX_HOME, 'config.toml');
    const text = fs.readFileSync(config, 'utf8');
    if (!text.includes(`[projects.${JSON.stringify(workdir)}]`)) fs.appendFileSync(config, `\n[projects.${JSON.stringify(workdir)}]\ntrust_level = "trusted"\n`);
  }
}

module.exports = { startAgent };
