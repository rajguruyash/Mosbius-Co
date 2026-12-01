/**
 * The app's side of a sandboxed Codex agent on macOS (see codexSandbox.ts for the two sandboxes).
 *
 * Codex runs inside its jail and is told to send every command and file edit to one command server, with running them
 * itself switched off. The app, not Codex, starts that server inside the agent's command sandbox and connects the two
 * over a private socket, through the one helper the jail lets Codex start. Codex's hooks come over the same socket.
 *
 * Nothing runs without that server: a tool call is refused unless the server is connected, alive and, as macOS reports
 * it, inside this agent's sandbox, and an agent whose server does not appear in time, or goes away, is stopped.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import type { SandboxFence } from './agentProcesses';

export const ENVIRONMENT_ID = 'mosbius';
const TEMP_PREFIX = 'mosbius-codex-tmp-';
/** macOS allows 103 bytes for a socket's path. */
const SOCKET_PATH_LIMIT = 103;
const FRAME_LIMIT = 16 * 1024 * 1024;

export interface CodexAgentSpec {
  agentId: string;
  /** The native Codex program. */
  codex: string;
  helper: string;
  codexHome: string;
  workdir: string;
  commandProfile: string;
  jailProfile: (folders: { socketDir: string; temporary: string }) => string;
  /** The environment the command server, and so every command, starts with. */
  serverEnv: Record<string, string>;
  fence: SandboxFence;
}

export interface PreparedCodexAgent {
  /** The profile Codex itself is started under: sandbox-exec -f <jail> <codex> ... */
  jail: string;
  /** What goes into the agent's Codex home, so commands go to the server and nowhere else. */
  environmentsToml: string;
  hookCommand: (event: string) => string;
  /** Codex's own temporary folder, the only one its jail lets it write (commands keep the system's). */
  temporary: string;
}

export interface CodexRuntimeDeps {
  /** A folder of the app's own that no agent may write (profiles; sockets when the path is short enough). */
  dir: string;
  /** The processes inside an agent's sandbox, from the native helper; `checked` false when it could not look. */
  sandboxed: (fence: SandboxFence) => { pids: number[]; checked: boolean };
  /** Handles a hook the way the app handles every agent's hooks; resolves with the answer. */
  hook: (payload: Record<string, unknown>) => Promise<unknown>;
  /** Stop the agent: its command server never came, or went away. */
  failed: (agentId: string, why: string) => void;
  /** Whether the person is holding the agent (paused or halted): it is not blamed for what it cannot do then. */
  held?: (agentId: string) => boolean;
  log?: (line: string) => void;
  graceMs?: number;
  pollMs?: number;
}

interface Agent {
  spec: CodexAgentSpec;
  token: string;
  socketDir: string;
  temporary: string;
  server: Server;
  files: string[];
  child: ChildProcess | null;
  bridge: Socket | null;
  verified: boolean;
  timer: NodeJS.Timeout | null;
  stopped: boolean;
}

export class CodexRuntime {
  private readonly agents = new Map<string, Agent>();
  constructor(private readonly deps: CodexRuntimeDeps) {}

  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  /** Whether another agent that is set up uses this Codex home: its settings would be overwritten. */
  homeInUse(home: string, agentId: string): boolean {
    return [...this.agents.values()].some((a) => a.spec.agentId !== agentId && a.spec.codexHome === home);
  }

  /** The folders and files agents must neither read nor write: sockets, the profiles the app starts them under, and
   *  every Codex's own temporary folder (also ones made later, by their names). */
  privatePaths(): string[] {
    return [this.deps.dir, join(realpathSync('/tmp'), `${TEMP_PREFIX}*`), ...[...this.agents.values()].map((a) => a.socketDir)];
  }

  /** Set an agent up: its private socket, its profiles, and what its Codex home must say. Replaces an earlier set-up. */
  async prepare(spec: CodexAgentSpec): Promise<PreparedCodexAgent> {
    this.stop(spec.agentId);
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    const name = randomBytes(6).toString('hex');
    const socketDir = Buffer.byteLength(join(this.deps.dir, `${name}.sock`)) <= SOCKET_PATH_LIMIT ? this.deps.dir : mkdtempSync('/tmp/mosbius-codex-');
    const socket = join(socketDir, `${name}.sock`);
    const commands = join(this.deps.dir, `${name}.commands.sb`), jail = join(this.deps.dir, `${name}.jail.sb`);
    // in /tmp, so a socket Codex makes there has a short path; named so that every agent's rules keep away from it
    const temporary = realpathSync(mkdtempSync(`/tmp/${TEMP_PREFIX}`));
    writeFileSync(commands, spec.commandProfile, { mode: 0o600 });
    writeFileSync(jail, spec.jailProfile({ socketDir, temporary }), { mode: 0o600 });
    const token = randomBytes(24).toString('hex');
    const agent: Agent = { spec, token, socketDir, temporary, server: null as unknown as Server, files: [socket, commands, jail], child: null, bridge: null, verified: false, timer: null, stopped: false };
    agent.server = createServer({ allowHalfOpen: true }, (c) => this.accept(agent, commands, c));
    await new Promise<void>((resolve, reject) => { agent.server.once('error', reject); agent.server.listen(socket, () => resolve()); });
    chmodSync(socket, 0o600);
    this.agents.set(spec.agentId, agent);
    const q = JSON.stringify;
    return {
      jail,
      temporary,
      environmentsToml: [`default = ${q(ENVIRONMENT_ID)}`, 'include_local = false', '', '[[environments]]', `id = ${q(ENVIRONMENT_ID)}`, `program = ${q(spec.helper)}`, `args = [${['bridge', socket, token].map((v) => q(v)).join(', ')}]`, ''].join('\n'),
      hookCommand: (event) => `mosbius-hook ${token} ${event} ${socket}`
    };
  }

  /** Codex has been started: its command server must now appear, inside the sandbox, and stay. */
  started(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.timer || agent.verified) return;
    const grace = this.deps.graceMs ?? 15_000, poll = this.deps.pollMs ?? 500;
    let waited = 0, outside = 0;
    agent.timer = setInterval(() => {
      if (this.deps.held?.(agentId)) return;
      waited += poll;
      const alive = agent.child !== null && agent.child.exitCode === null && agent.bridge !== null;
      if (alive && this.inSandbox(agent)) { this.verified(agent); return; }
      // a server just started needs a moment before macOS shows its sandbox
      outside = alive ? outside + poll : 0;
      if (outside >= 2_000) this.fail(agent, 'its command server is not in its sandbox');
      else if (waited >= grace) this.fail(agent, 'its command server did not start');
    }, poll);
  }

  /** Why a tool call of this agent must be refused, or null when it may go on to the app's other checks. */
  refusal(agentId: string): string | null {
    const agent = this.agents.get(agentId);
    if (!agent) return null;
    if (!agent.child || agent.child.exitCode !== null || !agent.bridge) return 'no command server is connected, so nothing may run';
    if (!this.inSandbox(agent)) return 'the command server is not in this agent\'s sandbox, so nothing may run';
    this.verified(agent);
    return null;
  }

  /** End the agent's command server and close its socket (the agent ended, or is set up again). */
  stop(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    this.agents.delete(agentId);
    agent.stopped = true;
    if (agent.timer) clearInterval(agent.timer);
    agent.timer = null;
    try { agent.child?.kill('SIGKILL'); } catch { /* gone */ }
    agent.bridge?.destroy();
    agent.server.close();
    for (const f of agent.files) rmSync(f, { force: true });
    if (agent.socketDir !== this.deps.dir) rmSync(agent.socketDir, { recursive: true, force: true });
    // Codex may still be writing there as it is ended; what is left over is cleared by macOS
    try { rmSync(agent.temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch (e) { this.deps.log?.(`codex ${agentId}: its temporary folder was not removed (${(e as Error).message})`); }
  }

  stopAll(): void {
    for (const id of [...this.agents.keys()]) this.stop(id);
  }

  private inSandbox(agent: Agent): boolean {
    const pid = agent.child?.pid;
    if (!pid) return false;
    const seen = this.deps.sandboxed(agent.spec.fence);
    return seen.checked && seen.pids.includes(pid);
  }

  private verified(agent: Agent): void {
    if (agent.timer) clearInterval(agent.timer);
    agent.timer = null;
    agent.verified = true;
  }

  private fail(agent: Agent, why: string): void {
    if (agent.stopped) return;
    const id = agent.spec.agentId;
    this.deps.log?.(`codex ${id}: ${why}`);
    this.stop(id);
    this.deps.failed(id, why);
  }

  private accept(agent: Agent, commands: string, c: Socket): void {
    let head = Buffer.alloc(0);
    c.on('error', () => { /* the other side went away */ });
    const first = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(0x0a);
      if (nl < 0) { if (head.length > 1024) c.destroy(); return; }
      c.removeListener('data', first);
      const [kind, token] = head.subarray(0, nl).toString('utf8').split(' ');
      const rest = head.subarray(nl + 1);
      if (token !== agent.token || agent.stopped) { this.deps.log?.(`codex ${agent.spec.agentId}: refused a connection`); c.destroy(); return; }
      if (kind === 'bridge') this.bridge(agent, commands, c, rest);
      else if (kind === 'hook') this.hookCall(agent, c, rest);
      else c.destroy();
    };
    c.on('data', first);
  }

  /** Start the command server in the agent's sandbox and join it to Codex. One at a time. */
  private bridge(agent: Agent, commands: string, c: Socket, rest: Buffer): void {
    if (agent.bridge) { this.deps.log?.(`codex ${agent.spec.agentId}: a second command connection was refused`); c.destroy(); return; }
    const child = spawn('/usr/bin/sandbox-exec', ['-f', commands, agent.spec.codex, 'exec-server', '--listen', 'stdio://'],
      { cwd: agent.spec.workdir, env: agent.spec.serverEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    agent.child = child;
    agent.bridge = c;
    child.stderr!.on('data', (d: Buffer) => this.deps.log?.(`codex ${agent.spec.agentId} command server: ${String(d).slice(0, 300)}`));
    if (rest.length) child.stdin!.write(rest);
    c.pipe(child.stdin!);
    child.stdout!.pipe(c);
    child.stdin!.on('error', () => { /* it ended */ });
    const gone = (): void => {
      if (agent.child !== child) return;
      agent.child = null;
      agent.bridge = null;
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      c.destroy();
      if (!agent.stopped && !this.deps.held?.(agent.spec.agentId)) this.fail(agent, 'its command server stopped');
    };
    child.once('exit', gone);
    child.once('error', gone);
    c.once('close', gone);
  }

  private hookCall(agent: Agent, c: Socket, rest: Buffer): void {
    const chunks = [rest];
    let size = rest.length;
    c.on('data', (d: Buffer) => { size += d.length; if (size > FRAME_LIMIT) c.destroy(); else chunks.push(d); });
    c.on('end', () => {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>; } catch { /* unreadable */ }
      // the app's id for this agent always wins; one of its subagents keeps its own beside it (as the hook shim does)
      const own = agent.spec.agentId;
      delete payload.subagent_id;
      if (typeof payload.agent_id === 'string' && payload.agent_id && payload.agent_id !== own) payload.subagent_id = payload.agent_id;
      payload.agent_id = own;
      const gate = payload.hook_event_name === 'PreToolUse';
      const why = gate ? this.refusal(own) : null;
      void this.deps.hook(payload).then((answer) => {
        c.end(JSON.stringify(why ? deny(`Mosbius & Co: ${why}.`) : answer ?? {}));
      }, () => {
        c.end(JSON.stringify(gate ? deny('Mosbius & Co could not check this tool call, so it was not allowed to run.') : {}));
      });
    });
  }
}

const deny = (reason: string): unknown => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
