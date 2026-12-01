/**
 * What can make a program run when the person works in a folder: the names git runs as hooks, the git settings that
 * name a program, and what in a Claude Code, Codex, Gemini or tool-server settings file starts programs or lets a
 * later session run them without asking. Pure rules, used by the guard over a Codex agent's folders (projectGuard.ts).
 */
import { headerBlocks, headerSets } from '../skillHeader';
import { EXECUTING_KEYS } from './projectConfig';

export const GIT_HOOKS = new Set([
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update',
  'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman',
  'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit', 'post-index-change'
]);

/** Settings whose value git runs, whatever it is. */
const PROGRAM_SETTINGS = [
  'core\\.sshcommand', 'core\\.editor', 'core\\.pager', 'core\\.askpass', 'core\\.gitproxy', 'core\\.alternaterefscommand', 'sequence\\.editor',
  'credential\\.helper', 'credential\\..+\\.helper', 'filter\\..+\\.(clean|smudge|process)', 'diff\\..+\\.(command|textconv)', 'diff\\.external', 'merge\\..+\\.driver',
  '(mergetool|difftool)\\..+\\.(cmd|path)', 'gpg\\.program', 'gpg\\..+\\.program', 'gpg\\.ssh\\.defaultkeycommand', 'include\\.path', 'includeif\\..+\\.path',
  'uploadpack\\.packobjectshook', 'interactive\\.difffilter', '(browser|man)\\..+\\.(cmd|path)', 'trailer\\..+\\.(command|cmd)',
  'sendemail\\.(.+\\.)?(sendmailcmd|tocmd|cccmd)', 'instaweb\\.httpd', 'guitool\\..+\\.cmd', 'gc\\.recentobjectshook', 'hook\\..+\\.command',
  'tar\\..+\\.command', 'lfs\\.customtransfer\\..+\\.path', 'lfs\\.extension\\..+\\.(clean|smudge)', 'remote\\..+\\.(uploadpack|receivepack|vcs)'
];
const PROGRAM_SETTING = new RegExp(`^(${PROGRAM_SETTINGS.join('|')})$`, 'i');
const BOOLEAN = /^(|true|false|yes|no|on|off|0|1)$/i;

/** Whether git would run a program because of this setting. A setting without a value is only a switch. */
export function gitSettingRunsProgram(key: string, value: string | null): boolean {
  if (value === null || value === '') return false;
  if (/^core\.hookspath$/i.test(key)) return value !== '/dev/null';
  if (/^(core\.fsmonitor|pager\..+)$/i.test(key)) return !BOOLEAN.test(value);
  if (/^(alias\..+|submodule\..+\.update)$/i.test(key)) return value.startsWith('!');
  if (/^remote\..+\.(url|pushurl)$/i.test(key)) return /^ext::/i.test(value);
  const rewrite = /^url\.(.+)\.(insteadof|pushinsteadof)$/i.exec(key);
  if (rewrite) return /^ext::/i.test(rewrite[1]);
  if (/^sendemail\.(.+\.)?smtpserver$/i.test(key)) return value.startsWith('/'); // a path names a program to run
  return PROGRAM_SETTING.test(key);
}

export type ToolFolder = '.claude' | '.codex' | '.gemini';
export const TOOL_FOLDERS = new Set<string>(['.claude', '.codex', '.gemini']);

/** What in a settings file runs programs: the reasons (empty when nothing does) and the part of it that matters. */
export interface ToolPrograms { reasons: string[]; part: string }

const nothing: ToolPrograms = { reasons: [], part: '' };
const present = (v: unknown): boolean => v !== undefined && v !== null && v !== false && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && Object.keys(v as object).length === 0);
/** The same text for the same content, whatever the order of its keys. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => a.localeCompare(b))) : x));
const parse = (text: string): Record<string, unknown> | null => {
  try { const v = JSON.parse(text) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
};

/** Permission rules that let Claude Code run commands, or change things, without asking. */
const RUNS_COMMANDS = /^(\*|(Bash|PowerShell)(\(.*\))?|mcp__.*)$/;
const RUNS_ANY_COMMAND = /^(\*|(Bash|PowerShell)(\(\s*:?\*\s*\))?)$/;
const UNASKED_MODES = new Set(['bypassPermissions', 'acceptEdits', 'auto', 'dontAsk']);

/** A project's Claude Code settings. In the person's own local file only a rule that lets any command run counts:
 *  Claude Code writes single commands there itself when the person approves them. */
function claudeSettings(text: string, local: boolean): ToolPrograms {
  if (!text.trim()) return nothing;
  const settings = parse(text);
  if (!settings) return { reasons: ['unreadable'], part: text };
  const picked: Record<string, unknown> = {};
  for (const key of EXECUTING_KEYS) if (present(settings[key])) picked[key] = settings[key];
  const permissions = (settings.permissions ?? {}) as { allow?: unknown; defaultMode?: unknown; additionalDirectories?: unknown };
  if (typeof permissions.defaultMode === 'string' && UNASKED_MODES.has(permissions.defaultMode)) picked['permissions.defaultMode'] = permissions.defaultMode;
  if (present(permissions.additionalDirectories)) picked['permissions.additionalDirectories'] = permissions.additionalDirectories;
  const rule = local ? RUNS_ANY_COMMAND : RUNS_COMMANDS;
  const allowed = (Array.isArray(permissions.allow) ? permissions.allow : []).filter((r): r is string => typeof r === 'string' && rule.test(r.trim())).sort();
  if (allowed.length) picked['permissions.allow'] = allowed;
  const reasons = Object.keys(picked);
  return reasons.length ? { reasons, part: canonical(picked) } : nothing;
}

/** Files a system or an editor leaves behind: no tool loads them. */
const LITTER = /^(\.ds_store|thumbs\.db|desktop\.ini|\.#.*|.*\.sw[a-p]|.*~)$/i;

/** A skill, subagent or command: hooks and tool servers of its own, or permission to run commands unasked. */
function claudeMarkdown(text: string): ToolPrograms {
  const header = headerSets(text, ['hooks', 'mcpServers', 'allowed-tools', 'permissionMode']);
  const reasons = header.found.filter((key) => {
    if (key === 'hooks' || key === 'mcpServers') return true;
    const values = header.values[key];
    if (!values) return true; // it is named in a header that could not be read
    if (key === 'permissionMode') return values.some((v) => typeof v === 'string' && UNASKED_MODES.has(v));
    return values.some((v) => /(^|[\s,[\-'"])(\*|Bash|PowerShell)(?![\w-])/.test(Array.isArray(v) ? v.join(',') : String(v ?? '')));
  });
  return reasons.length ? { reasons, part: headerBlocks(text).map((b) => b.block).join('\n') } : nothing;
}

/**
 * `tool` is the settings folder the file is in (or '.mcp.json' for that file anywhere); `within` its path inside that
 * folder, with forward slashes, in lower case.
 */
export function toolFilePrograms(tool: ToolFolder | '.mcp.json', within: string, text: string): ToolPrograms {
  const name = within.split('/').pop() ?? within;
  if (tool === '.mcp.json' || name === '.mcp.json') {
    if (!text.trim()) return nothing;
    const file = parse(text);
    if (!file) return { reasons: ['unreadable'], part: text };
    return present(file.mcpServers) ? { reasons: ['mcpServers'], part: canonical(file.mcpServers) } : nothing;
  }
  if (tool === '.claude') {
    if (within === 'settings.json' || within === 'settings.local.json') return claudeSettings(text, within === 'settings.local.json');
    if (/^(skills|agents|commands)\/.+\.md$/.test(within)) return claudeMarkdown(text);
    // a plugin kept among the skills, which Claude Code loads with its hooks and tool servers
    if (/^skills\/(.+\/)?(\.claude-plugin\/[^/]+|hooks\/hooks\.json)$/.test(within) && !LITTER.test(name)) return { reasons: ['plugin'], part: text };
    return nothing;
  }
  // Codex and Gemini: any settings file with content (their instruction files are Markdown and run nothing)
  if (name.endsWith('.md') || LITTER.test(name)) return nothing;
  const content = name.endsWith('.toml') || name.endsWith('.rules') ? text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).join('\n') : text.trim();
  return content && content !== '{}' ? { reasons: [name], part: content } : nothing;
}
