/**
 * What the app starts when nobody is at the keyboard — a request in the orchestrator's spawn queue, a voice hire:
 *
 *   - Claude Code or Codex, the CLIs whose controls were verified, or the person's own configured default command;
 *   - no other option than the model and the reasoning effort. Options about permissions or the sandbox are dropped:
 *     the person's automatic-mode setting decides them;
 *   - only in a folder the person has started an agent in (or one inside it).
 */
import { realpathSync, statSync } from 'node:fs';
import { defaultCommandForProvider, inferAgentProvider, normalizeAgentProvider, type AgentProvider } from '../../shared/agentProvider';
import { tokenizeCommand } from '../../shared/commandLine';

export interface UnattendedSpawn {
  command?: unknown;
  provider?: unknown;
  model?: unknown;
  /** The folder, with `~` already expanded. */
  cwd: string;
  /** The person's configured default command. */
  defaultCommand?: string;
  /** Whether the person has given an agent this folder. */
  allows: (folder: string) => boolean;
}

export type SpawnDecision =
  | { ok: true; command: string; provider: AgentProvider; model?: string }
  | { ok: false; reason: string };

const VERIFIED = ['claude', 'codex'];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;
const EFFORT = /^(none|minimal|low|medium|high|xhigh|max)$/i;
/** Options about permissions and the sandbox, with whether each takes a value. They are dropped. */
const PERMISSION: Record<string, Record<string, boolean>> = {
  claude: { '--permission-mode': true, '--dangerously-skip-permissions': false, '--allow-dangerously-skip-permissions': false },
  codex: { '-a': true, '--ask-for-approval': true, '-s': true, '--sandbox': true, '--full-auto': false, '--yolo': false, '--dangerously-bypass-approvals-and-sandbox': false }
};
const ALLOWED = 'only Claude Code, Codex or your configured default command, with --model (and --effort for Claude Code, -c model_reasoning_effort=… for Codex)';

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The model and effort options of a command line; permission options are left out, anything else is refused. */
function keptOptions(provider: AgentProvider, tokens: string[]): string[] | { refused: string } {
  const out: string[] = [];
  const permission = PERMISSION[provider] ?? {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    const value = (): string | undefined => (eq > 0 ? token.slice(eq + 1) : tokens[++i]);
    if (Object.prototype.hasOwnProperty.call(permission, name)) { if (permission[name] && eq < 0) i++; continue; }
    if (name === '--model' || (provider === 'codex' && name === '-m')) {
      const v = value();
      if (!v || !MODEL.test(v)) return { refused: `the model "${v ?? ''}"` };
      out.push(name, v);
    } else if (provider === 'claude' && name === '--effort') {
      const v = value();
      if (!v || !EFFORT.test(v)) return { refused: `the effort "${v ?? ''}"` };
      out.push(name, v);
    } else if (provider === 'codex' && (name === '-c' || name === '--config')) {
      const setting = /^model_reasoning_effort=(["']?)([a-z]+)\1$/i.exec(value() ?? '');
      if (!setting || !EFFORT.test(setting[2])) return { refused: `the setting "${token}${eq > 0 ? '' : ` ${tokens[i] ?? ''}`}"` };
      out.push('-c', `model_reasoning_effort=${setting[2]}`);
    } else return { refused: `"${token}"` };
  }
  return out;
}

export function checkUnattendedSpawn(request: UnattendedSpawn): SpawnDecision {
  const refuse = (what: string): SpawnDecision => ({ ok: false, reason: `${what} is not allowed: a spawn nobody typed may use ${ALLOWED}` });

  let folder: string;
  try {
    folder = realpathSync(request.cwd);
    if (!statSync(folder).isDirectory()) throw new Error('not a folder');
  } catch { return { ok: false, reason: `"cwd" is not a folder that exists (${request.cwd})` }; }
  if (!request.allows(folder)) return { ok: false, reason: `"cwd" ${folder} is not a folder you have started an agent in. Ask the person to start one there first, or use a folder they have` };

  const model = text(request.model);
  if (model && !MODEL.test(model)) return refuse(`the model "${model}"`);
  const wanted = normalizeAgentProvider(request.provider);
  if (text(request.provider) && !wanted) return refuse(`the provider "${text(request.provider)}"`);
  const fallback = text(request.defaultCommand) || 'claude';
  const fallbackProvider = inferAgentProvider(fallback);
  const requested = text(request.command);

  // nothing named, or the person's own default command written out: that command, as the person configured it
  if (!requested || requested === fallback) {
    if (!wanted || wanted === fallbackProvider) return { ok: true, command: fallback, provider: fallbackProvider, ...(model ? { model } : {}) };
    if (requested) return refuse(`the provider "${wanted}" with your default command`);
    if (!VERIFIED.includes(wanted)) return refuse(`the provider "${wanted}"`);
    return { ok: true, command: defaultCommandForProvider(wanted, fallback), provider: wanted, ...(model ? { model } : {}) };
  }

  const [program, ...rest] = tokenizeCommand(requested);
  const defaultProgram = tokenizeCommand(fallback)[0];
  if (!VERIFIED.includes(program) && program !== defaultProgram) return refuse(`the program "${program}"`);
  const provider: AgentProvider = VERIFIED.includes(program) ? (program as AgentProvider) : fallbackProvider;
  if (wanted && wanted !== provider) return refuse(`the provider "${wanted}" with the command "${program}"`);
  const kept = keptOptions(provider, rest);
  if (!Array.isArray(kept)) return refuse(kept.refused);
  const quoted = (t: string): string => (/\s/.test(t) ? `"${t}"` : t);
  return { ok: true, command: [program, ...kept].map(quoted).join(' '), provider, ...(model ? { model } : {}) };
}
