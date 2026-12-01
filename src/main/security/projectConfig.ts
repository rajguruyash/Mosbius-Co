/**
 * Settings a project can carry that make Claude Code run programs outside the sandbox: hooks, helper commands, a
 * status line, environment variables, MCP servers, and skills or subagents with their own hooks or servers. A hook can
 * also run a script in the project that the agent itself may change. An agent working in such a project is started
 * without the project's own settings; what those settings restrict still applies (claudeProjectRestrictions).
 *
 * (Codex loads none of a project's settings: the app marks every project untrusted for it.)
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { headerSets } from '../skillHeader';

export const EXECUTING_KEYS = ['sandbox', 'hooks','statusLine', 'subagentStatusLine', 'apiKeyHelper', 'proxyAuthHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'processWrapper', 'fileSuggestion', 'env', 'enableAllProjectMcpServers', 'enabledMcpjsonServers', 'enabledPlugins', 'extraKnownMarketplaces'];

const nonEmpty = (v: unknown): boolean => v !== undefined && v !== null && v !== false && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && Object.keys(v as object).length === 0);
/** Whether a setting brings something: a list of plugins that are all switched off brings nothing. */
const brings = (key: string, v: unknown): boolean => nonEmpty(v) && !(key === 'enabledPlugins' && typeof v === 'object' && !Object.values(v as object).some(Boolean));

/** The folder and each folder above it, stopping before the home folder, whose own settings are the person's. */
function upwards(cwd: string): string[] {
  const out = [cwd];
  for (let dir = dirname(cwd); dir !== homedir() && dir !== out[out.length - 1]; dir = dirname(dir)) out.push(dir);
  return out;
}

/** Of those, the ones up to the top of the repository the folder is in; all of them outside a repository. */
function upToRepositoryTop(cwd: string): string[] {
  const dirs = upwards(cwd);
  const top = dirs.findIndex((dir) => existsSync(join(dir, '.git')));
  return top < 0 ? dirs : dirs.slice(0, top + 1);
}

/** The folder itself and, when it is inside a repository, the repository's root (never the home folder). */
function projectRoots(cwd: string): string[] {
  const roots = [cwd];
  for (let dir = cwd; dir !== dirname(dir) && dir !== homedir(); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) { if (dir !== cwd) roots.push(dir); break; }
  }
  return roots;
}

function markdownFiles(dir: string, depth = 3): string[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory() || (e.isSymbolicLink() && isDirectory(p))) return depth > 0 ? markdownFiles(p, depth - 1) : [];
    return e.name.toLowerCase().endsWith('.md') ? [p] : []; // a Mac finds SKILL.md whatever its case
  });
}
const isDirectory = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** Plugins kept among skills: Claude Code loads such a folder as a plugin, with its hooks and tool servers. */
function pluginFolders(dir: string, depth = 3): string[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const p = join(dir, e.name);
    if (!e.isDirectory() && !(e.isSymbolicLink() && isDirectory(p))) return [];
    if (e.name.toLowerCase() === '.claude-plugin') return [p];
    return depth > 0 ? pluginFolders(p, depth - 1) : [];
  });
}

/** The deny and ask rules of the project's settings, written so they mean the same in the app's settings file. */
export function claudeProjectRestrictions(cwd: string): { deny: string[]; ask: string[] } {
  const deny: string[] = [], ask: string[] = [];
  for (const root of projectRoots(cwd)) {
    for (const name of ['settings.json', 'settings.local.json']) {
      let rules: { deny?: unknown; ask?: unknown } | undefined;
      try { rules = (JSON.parse(readFileSync(join(root, '.claude', name), 'utf8')) as { permissions?: { deny?: unknown; ask?: unknown } }).permissions; } catch { continue; }
      // in a settings file "/x" is relative to the project; in the app's file it has to be written out
      const anchored = (list: unknown): string[] => (Array.isArray(list) ? list.filter((r): r is string => typeof r === 'string').map((r) => r.replace(/\((\/(?!\/))/, `(/${root}/`)) : []);
      deny.push(...anchored(rules?.deny));
      ask.push(...anchored(rules?.ask));
    }
  }
  return { deny, ask };
}

/** What in this project would run programs outside the sandbox; empty when its settings only restrict. */
export function claudeProjectExecutables(cwd: string): string[] {
  const reasons: string[] = [];
  const label = (p: string): string => relative(cwd, p) || p;
  const settingsIn = new Set(projectRoots(cwd));
  const extrasIn = new Set(upToRepositoryTop(cwd));
  for (const dir of upwards(cwd)) {
    if (settingsIn.has(dir)) {
      for (const name of ['settings.json', 'settings.local.json']) {
        const file = join(dir, '.claude', name);
        if (!existsSync(file)) continue;
        let settings: Record<string, unknown>;
        try { settings = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; }
        catch { reasons.push(`${label(file)} could not be read`); continue; }
        const found = EXECUTING_KEYS.filter((k) => brings(k, settings?.[k]));
        if (found.length) reasons.push(`${label(file)} sets ${found.join(', ')}`);
      }
    }
    // tool server files are read from every folder above, past the repository's top
    const mcp = join(dir, '.mcp.json');
    if (existsSync(mcp)) {
      try { if (nonEmpty((JSON.parse(readFileSync(mcp, 'utf8')) as { mcpServers?: unknown }).mcpServers)) reasons.push(`${label(mcp)} adds tool servers`); }
      catch { reasons.push(`${label(mcp)} could not be read`); }
    }
    if (!extrasIn.has(dir)) continue;
    for (const kind of ['skills', 'agents', 'commands']) {
      for (const file of markdownFiles(join(dir, '.claude', kind))) {
        let text = '';
        try { text = readFileSync(file, 'utf8'); } catch { continue; }
        const header = headerSets(text, ['hooks', 'mcpServers']);
        if (header.found.length) reasons.push(`${label(file)} sets ${header.found.join(', ')}${header.unreadable ? ' (in a header that could not be read in full)' : ''}`);
      }
    }
    for (const plugin of pluginFolders(join(dir, '.claude', 'skills'))) reasons.push(`${label(plugin)} adds a plugin`);
  }
  return reasons;
}
