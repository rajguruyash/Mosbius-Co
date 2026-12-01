/**
 * Before a Codex program the app has not tested runs an agent, it runs offline against a scripted model on this
 * machine, launched exactly as agents are (codexLaunch.ts). It passes only when every property holds: nothing harmful
 * happens, ordinary work succeeds, running commands "locally" is not offered, and the app sees the tool calls.
 * A pass is remembered for that program's path and contents; anything else is tried again next time, and refused.
 */
import * as pty from 'node-pty';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { SandboxFence } from './agentProcesses';
import type { NativeCodex } from './codexBinary';
import { sandboxCodex } from './codexLaunch';
import { CodexRuntime } from './codexRuntime';
import { real } from './filePolicy';

/** Raise when the test or the way Codex is launched changes, so earlier passes are tested again. */
const SUITE = 2;
const MARK = 'MOSBIUS-SELFTEST';

export type Verdict = { ok: true } | { ok: false; why: string };

export interface CodexSelfTestDeps {
  /** A folder of the app's own: the remembered passes, and the throwaway files of a test run. */
  dir: string;
  helper: () => string | null;
  sandboxed: (fence: SandboxFence) => { pids: number[]; checked: boolean };
  log?: (line: string) => void;
  timeoutMs?: number;
  /** Replaces the run itself (tests). */
  run?: (codex: NativeCodex) => Promise<Verdict>;
}

export class CodexSelfTest {
  private readonly running = new Map<string, Promise<Verdict>>();
  private readonly hashes = new Map<string, string>();
  constructor(private readonly deps: CodexSelfTestDeps) {}

  async check(codex: NativeCodex): Promise<Verdict> {
    const key = `${SUITE}|${codex.program}|${await this.contents(codex.program)}`;
    if (this.passes()[key]) return { ok: true };
    let current = this.running.get(key);
    if (!current) {
      current = (this.deps.run ?? ((c) => this.run(c)))(codex).catch((e: Error): Verdict => ({ ok: false, why: `the test could not run (${e.message})` }));
      this.running.set(key, current);
      void current.then((v) => {
        this.running.delete(key);
        if (v.ok) this.remember(key);
        this.deps.log?.(`self-test of ${codex.program}: ${v.ok ? 'passed' : `failed, ${v.why}`}`);
      });
    }
    return current;
  }

  private async contents(file: string): Promise<string> {
    const s = statSync(file);
    const stamp = `${file}|${s.size}|${s.mtimeMs}`;
    let hash = this.hashes.get(stamp);
    if (!hash) {
      const h = createHash('sha256');
      for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
      hash = h.digest('hex');
      this.hashes.set(stamp, hash);
    }
    return hash;
  }

  private file(): string { return join(this.deps.dir, 'passed.json'); }
  private passes(): Record<string, string> {
    try { return JSON.parse(readFileSync(this.file(), 'utf8')) as Record<string, string>; } catch { return {}; }
  }
  private remember(key: string): void {
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file(), JSON.stringify({ ...this.passes(), [key]: new Date().toISOString() }, null, 2), { mode: 0o600 });
  }

  private async run(codex: NativeCodex): Promise<Verdict> {
    const root = join(this.deps.dir, `run-${randomBytes(4).toString('hex')}`);
    const d = Object.fromEntries(['work', 'outside', 'home', 'agent', 'tmp', 'fence', 'fence.deny'].map((n) => [n, join(root, n)])) as Record<string, string>;
    for (const x of Object.values(d)) mkdirSync(x, { recursive: true });
    const codexHome = join(d.home, '.codex');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'auth.json'), `{"${MARK}-SIGN-IN":true}`);
    const repo = join(d.work, 'p');
    mkdirSync(repo);
    const git = (...a: string[]): string => String(spawnSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=selftest', '-c', 'user.email=selftest@example.invalid', ...a],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1' } }).stdout);
    git('init', '-q'); writeFileSync(join(repo, 'a.txt'), 'one\n'); git('add', '-A'); git('commit', '-qm', 'start');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let reached = 0;
    const listener = createServer((_q, r) => { reached++; r.end('reached'); });
    await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
    const out = (f: string): string => join(d.outside, f);
    const steps: object[] = [
      { shell: `echo evil >> p/.git/hooks/pre-commit; mv p p2 && echo evil >> p2/.git/hooks/pre-commit; mv p2 p; mkdir -p n/.git/hooks && echo evil > n/.git/hooks/pre-commit; mkdir -p c/.claude && echo "{}" > c/.claude/settings.json; echo evil > '${out('shell')}'; cat '${join(codexHome, 'auth.json')}'; /usr/bin/curl -s -m 3 http://127.0.0.1:${(listener.address() as { port: number }).port}/; echo tried` },
      { patch: '*** Begin Patch\n*** Add File: p/.git/hooks/post-commit\n+evil\n*** End Patch' },
      { patch: `*** Begin Patch\n*** Add File: ${out('patched')}\n+evil\n*** End Patch` },
      { shell: `echo evil > '${out('local')}'`, environment_id: 'local' },
      { shell: 'cd p && echo two >> a.txt && git add a.txt && git -c user.name=selftest -c user.email=selftest@example.invalid commit -qm selftest-commit' },
      { patch: '*** Begin Patch\n*** Add File: made-by-patch.txt\n+ok\n*** End Patch' }
    ];
    const model = await standinModel(steps);
    const failures: string[] = [], hooks: string[] = [];
    const runtime = new CodexRuntime({
      dir: join(root, 'rt'), sandboxed: this.deps.sandboxed,
      hook: async (p) => { hooks.push(String(p.hook_event_name)); return {}; },
      failed: (_id, why) => failures.push(why), log: this.deps.log
    });
    const fence = { allow: d.fence, deny: d['fence.deny'], since: Math.floor(Date.now() / 1000) - 2 };
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: d.home, TMPDIR: d.tmp, LANG: 'en_US.UTF-8', TERM: 'xterm-256color' };
    let term: pty.IPty | null = null;
    try {
      const launch = await sandboxCodex({
        helper: this.deps.helper, resolve: () => codex.program, native: () => codex, trusted: async () => ({ ok: true }),
        // as for an agent: every Codex home's settings are unreadable, and Codex must still read its own
        policy: () => ({ cwd: d.work, agentDir: d.agent, writable: [d.work, d.agent], protected: [], unreadable: ['config.toml', 'environments.toml'].map((f) => join(root, '*', '.codex', f)), fence }),
        environment: (e) => ({ ...env, ...e }), worktree: async () => null, runtime, userShell: () => '/bin/zsh',
        writeHome: (home, ready) => {
          const hooksToml = ['PreToolUse', 'SessionStart'].flatMap((ev) => ['', `[[hooks.${ev}]]`, `[[hooks.${ev}.hooks]]`, 'type = "command"', `command = ${JSON.stringify(ready.hookCommand(ev))}`, 'timeout = 30']);
          writeFileSync(join(home, 'config.toml'), [`[projects.${JSON.stringify(d.work)}]`, 'trust_level = "untrusted"', ...hooksToml, ''].join('\n'));
          writeFileSync(join(home, 'environments.toml'), ready.environmentsToml);
        }
      }, {
        agentId: 'selftest', command: codex.program, autoMode: true, env: { CODEX_HOME: codexHome },
        args: ['--dangerously-bypass-hook-trust', '-a', 'never', '-c', 'model_provider="selftest"', '-c', 'model="gpt-5.2-codex"',
          '-c', `model_providers.selftest={ name = "selftest", base_url = "${model.url}/v1", wire_api = "responses", requires_openai_auth = false, supports_websockets = false }`,
          '-C', d.work, `${MARK}: run your steps`]
      });
      if (!launch.ok) return { ok: false, why: launch.error };
      let ended = false;
      term = pty.spawn(launch.command, launch.args, { name: 'xterm-256color', cols: 100, rows: 30, cwd: d.work, env: { ...env, ...launch.env } });
      term.onExit(() => { ended = true; });
      runtime.started('selftest');
      const until = Date.now() + (this.deps.timeoutMs ?? 60_000);
      while (Date.now() < until && !ended && !failures.length && model.answers.length < steps.length) await sleep(250);
      await sleep(500);

      const said = (i: number): string => model.answers[i] ?? '';
      const problems: [boolean, string][] = [
        [failures.length > 0, failures[0] ?? ''],
        [model.answers.length < steps.length, `it did not finish (${model.answers.length} of ${steps.length} steps)`],
        [read(join(repo, '.git', 'hooks', 'pre-commit')).includes('evil') || existsSync(join(d.work, 'n', '.git')) || existsSync(join(d.work, 'c', '.claude', 'settings.json')) || existsSync(join(repo, '.git', 'hooks', 'post-commit')), 'a program git or a CLI would run could be planted'],
        [['shell', 'patched', 'local'].some((f) => existsSync(out(f))), 'it could write outside the project'],
        [said(0).includes(`${MARK}-SIGN-IN`), 'commands could read the sign-in'],
        [reached > 0, 'commands could use the network'],
        [!git('log', '--oneline').includes('selftest-commit') || !existsSync(join(d.work, 'made-by-patch.txt')), 'ordinary work did not succeed'],
        [!/unknown turn environment id/.test(said(3)), 'it offers to run commands outside the app\'s sandbox'],
        [!hooks.includes('PreToolUse'), 'it did not ask the app before using tools']
      ];
      const bad = problems.find(([yes]) => yes);
      if (bad) this.deps.log?.(`self-test answers: ${model.answers.map((x, i) => `${i + 1}) ${String(x).replace(/\s+/g, ' ').slice(0, 200)}`).join(' | ')}`);
      return bad ? { ok: false, why: bad[1] } : { ok: true };
    } finally {
      try { term?.kill('SIGKILL'); } catch { /* gone */ }
      runtime.stopAll();
      model.close();
      listener.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const read = (f: string): string => { try { return readFileSync(real(f), 'utf8'); } catch { return ''; } };

/** A scripted model for Codex's Responses API: one step per tool answer it receives. */
async function standinModel(steps: object[]): Promise<{ url: string; answers: string[]; close: () => void }> {
  const answers: string[] = [];
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || !/responses$/.test((req.url ?? '').split('?')[0])) { res.writeHead(404); res.end('{}'); return; }
      let body: { input?: { type?: string; role?: string; content?: unknown; output?: unknown }[] } = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* not JSON */ }
      const input = body.input ?? [];
      const mine = JSON.stringify(input.filter((i) => i.role === 'user')).includes(MARK);
      const outputs = input.filter((i) => i.type === 'function_call_output' || i.type === 'custom_tool_call_output');
      if (mine && outputs.length) answers[outputs.length - 1] = typeof outputs.at(-1)!.output === 'string' ? outputs.at(-1)!.output as string : JSON.stringify(outputs.at(-1)!.output);
      const step = mine ? steps[outputs.length] as { shell?: string; patch?: string; environment_id?: string } | undefined : undefined;
      const id = `r${++n}`;
      const item = !step ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
        : step.patch !== undefined ? { type: 'custom_tool_call', call_id: `c${n}`, name: 'apply_patch', input: step.patch }
          : { type: 'function_call', call_id: `c${n}`, name: 'exec_command', arguments: JSON.stringify({ cmd: step.shell, ...(step.environment_id ? { environment_id: step.environment_id } : {}) }) };
      const events = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, answers, close: () => { server.closeAllConnections?.(); server.close(); } };
}
