/**
 * The posture every agent process is started in, applied by the app to the final command line, whoever wrote it (the
 * Add Agent form, a restore, a worker request, voice):
 *
 *   - automatic execution only where the boundaries were verified: Claude Code and Codex on macOS. Everything else
 *     asks first, whatever the command says;
 *   - no option may switch the sandbox, the app's hooks or its settings off;
 *   - settings a project carries that run programs (hooks and the like) are not loaded: Claude Code is told to use
 *     only the person's own settings (the project's CLAUDE.md is still read), and Codex runs in the app's sandbox
 *     (main/security/codexLaunch.ts) with the project marked untrusted.
 */
import type { AgentProvider } from './agentProvider';

export function autoModeSupported(provider: AgentProvider, platform: string): boolean {
  return platform === 'darwin' && (provider === 'claude' || provider === 'codex');
}

export interface CodexPosture {
  /** Folders whose own .codex settings must not load. */
  untrusted: string[];
}

export interface PostureInput {
  provider: AgentProvider;
  /** The final argument list, without the program name. */
  args: string[];
  autoMode: boolean;
  platform: string;
  codex?: CodexPosture;
  /** The settings file the app passes to Claude Code; any other is removed. */
  appSettings?: string;
  /** The app's sandbox and checks could not be set up for this start: it asks first. */
  unprepared?: boolean;
  /** What in this project's own settings would run programs outside the sandbox (Claude Code). */
  projectReasons?: string[];
  /** The agent's working folder. */
  cwd?: string;
}

export interface Posture {
  args: string[];
  /** Whether the process starts in an automatic mode. */
  auto: boolean;
  /** What to tell the person. */
  notices: string[];
  /** Variables to add to the process's environment. */
  env: Record<string, string>;
}

interface Rule {
  /** The option's spellings. */
  names: string[];
  /** Whether the option takes a value. */
  value?: boolean;
  /** Remove only when the value matches. */
  when?: (value: string) => boolean;
}

const LABEL: Partial<Record<AgentProvider, string>> = {
  claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', antigravity: 'Antigravity', grok: 'Grok', kimi: 'Kimi Code', qwen: 'Qwen Code',
  opencode: 'OpenCode', crush: 'Crush', pi: 'Pi', copilot: 'Copilot', cursor: 'Cursor', custom: 'This command'
};

/** Options that turn off the sandbox, the app's hooks or its settings. Never allowed. */
function boundaryRules(provider: AgentProvider, appSettings?: string): Rule[] {
  if (provider === 'claude') {
    return [
      { names: ['--bare'] }, { names: ['--safe-mode'] },
      { names: ['--settings'], value: true, when: (v) => v !== appSettings },
      { names: ['--setting-sources'], value: true }
    ];
  }
  if (provider === 'codex') {
    const key = (v: string) => /^\s*(sandbox_mode|sandbox_permissions|sandbox_workspace_write|default_permissions|permissions\.|hooks\b|hooks\.|features\.(codex_)?hooks|projects\.)/.test(v);
    return [
      { names: ['--dangerously-bypass-approvals-and-sandbox'] }, { names: ['--yolo'] }, { names: ['--full-auto'] },
      { names: ['-c', '--config'], value: true, when: key },
      { names: ['--disable', '--enable'], value: true, when: (v) => /hooks/.test(v) },
      // a remote Codex server runs the commands where the app's sandbox does not apply
      { names: ['--remote', '--remote-auth-token-env'], value: true },
      // the app's sandbox replaces sandbox modes and extra writable folders
      { names: ['-s', '--sandbox'], value: true },
      { names: ['--add-dir'], value: true }
    ];
  }
  return [];
}

/** Options that let a CLI act without asking. Removed wherever automatic mode is not allowed. */
function autoRules(provider: AgentProvider): Rule[] {
  const yolo: Rule[] = [{ names: ['--yolo'] }, { names: ['-y'] }];
  const approvalMode: Rule = { names: ['--approval-mode'], value: true, when: (v) => v !== 'default' && v !== 'plan' };
  switch (provider) {
    case 'claude': return [{ names: ['--dangerously-skip-permissions'] }, { names: ['--allow-dangerously-skip-permissions'] }, { names: ['--permission-mode'], value: true, when: (v) => v !== 'default' && v !== 'plan' && v !== 'manual' }];
    case 'codex': return [{ names: ['-a', '--ask-for-approval'], value: true, when: (v) => v !== 'untrusted' }, { names: ['-c', '--config'], value: true, when: (v) => /^\s*approval_policy/.test(v) }];
    case 'gemini': return [...yolo, approvalMode];
    case 'qwen': return [...yolo, approvalMode];
    case 'antigravity': return [{ names: ['--dangerously-skip-permissions'] }, ...yolo];
    case 'grok': return [{ names: ['--permission-mode'], value: true, when: (v) => v !== 'default' && v !== 'plan' }, { names: ['--always-approve'] }, ...yolo];
    case 'crush': return yolo;
    case 'pi': return [{ names: ['--approve'] }, ...yolo];
    case 'kimi': return [{ names: ['--auto'] }, ...yolo];
    case 'copilot': return [{ names: ['--allow-all-tools'] }, { names: ['--allow-all'] }, { names: ['--no-ask-user'] }, { names: ['--allow-tool'], value: true }, { names: ['-s'], when: undefined }, ...yolo];
    case 'cursor': return [{ names: ['--force'] }, { names: ['-f'] }, { names: ['--trust'] }, ...yolo];
    default: return [...yolo, { names: ['--dangerously-skip-permissions'] }];
  }
}

/** What each CLI is told so that it asks, over whatever its own settings say. */
function askArgs(provider: AgentProvider): string[] {
  if (provider === 'claude') return ['--permission-mode', 'default'];
  if (provider === 'codex') return ['-a', 'untrusted'];
  if (provider === 'gemini' || provider === 'qwen') return ['--approval-mode=default'];
  return [];
}

function strip(args: string[], rules: Rule[]): { args: string[]; removed: string[] } {
  const out: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    let dropped = false;
    for (const rule of rules) {
      const inline = rule.names.find((n) => n.startsWith('--') && token.startsWith(`${n}=`));
      if (inline) {
        if (!rule.value || !rule.when || rule.when(token.slice(inline.length + 1))) { removed.push(token); dropped = true; }
        break;
      }
      if (!rule.names.includes(token)) continue;
      if (!rule.value) { removed.push(token); dropped = true; break; }
      const value = args[i + 1];
      if (value === undefined) { removed.push(token); dropped = true; break; }
      if (!rule.when || rule.when(value)) { removed.push(`${token} ${value}`); i++; dropped = true; }
      break;
    }
    if (!dropped) out.push(token);
  }
  return { args: out, removed };
}

/** Copilot's `-s` belongs to its approve-everything preset; on its own it is harmless, so only drop it beside it. */
function copilotShortFlag(provider: AgentProvider, original: string[], rules: Rule[]): Rule[] {
  if (provider !== 'copilot') return rules;
  return rules.filter((r) => !(r.names[0] === '-s' && !original.includes('--allow-all-tools')));
}

/** Options go before the other arguments, but after a Codex subcommand (`resume`, `exec`), which reads them as its own. */
export function before(args: string[], extra: string[]): string[] {
  return args[0] === 'resume' || args[0] === 'exec' ? [args[0], ...extra, ...args.slice(1)] : [...extra, ...args];
}

export function finalizeAgentArgs(input: PostureInput): Posture {
  const { provider, platform } = input;
  const label = LABEL[provider] ?? provider;
  const supported = autoModeSupported(provider, platform) && !input.unprepared;
  const risky = provider === 'claude' && (input.projectReasons?.length ?? 0) > 0;
  const auto = input.autoMode && supported;
  const notices: string[] = [];
  const env: Record<string, string> = {};

  const bounded = strip(input.args, boundaryRules(provider, input.appSettings));
  // `-s`/`--add-dir` for Codex are replaced by the app's sandbox rather than reported as an attempt to leave it
  const removedBoundary = bounded.removed.filter((r) => !/^(-s|--sandbox)[ =]workspace-write$|^--add-dir[ =]/.test(r));
  if (removedBoundary.length) notices.push(`Removed options that would turn off the sandbox or the app's checks: ${removedBoundary.join(', ')}.`);
  let args = bounded.args;

  if (!supported) {
    const asked = strip(args, copilotShortFlag(provider, input.args, autoRules(provider)));
    args = before(asked.args, askArgs(provider));
    if (input.unprepared) notices.push('Automatic mode is off: the harness folder is not set up, so the app\'s sandbox does not apply.');
    else if (input.autoMode || asked.removed.length) {
      notices.push(`Automatic mode is off for ${label}${platform === 'darwin' ? '' : ' on this system'}: its security boundaries have not been verified, so it asks before acting.`);
    }
  } else if (auto) {
    if (provider === 'claude') args = [...strip(args, autoRules('claude')).args, '--permission-mode', 'bypassPermissions'];
    else if (provider === 'codex') args = before(strip(args, autoRules('codex')).args, ['-a', 'never']);
  }

  if (risky) {
    // only the person's own settings load; the project's folder is added back so its CLAUDE.md is still read
    args = [...args, '--setting-sources', 'user', ...(input.cwd ? ['--add-dir', input.cwd] : [])];
    env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
    notices.push(`This project's own Claude settings are not loaded, because they would run programs outside the sandbox (${input.projectReasons!.join('; ')}). Its CLAUDE.md is still read; its skills, subagents and commands are not.`);
  }

  if (provider === 'codex' && input.codex && platform === 'darwin') {
    // the app's sandbox is put around Codex when it is started (main/security/codexLaunch.ts); projects are never trusted
    args = before(args, input.codex.untrusted.flatMap((p) => ['-c', `projects.${JSON.stringify(p)}.trust_level="untrusted"`]));
  } else if (provider === 'codex' && platform !== 'darwin') {
    // off macOS the profile is not verified: keep Codex's own workspace sandbox
    args = before(args, ['-s', 'workspace-write']);
  }
  return { args, auto, notices, env };
}
