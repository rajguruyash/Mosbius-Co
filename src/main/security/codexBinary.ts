/**
 * The Codex program itself, behind whatever starts it: the app jails and sandboxes the native program, so a script
 * that launches it (npm's `codex`) has to be followed to it. Anything that cannot be followed is not run.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { real } from './filePolicy';

export interface NativeCodex {
  program: string;
  /** Tools Codex ships beside itself (ripgrep), which its commands expect on PATH. */
  pathDirs: string[];
}

/** Mach-O, thin or universal. */
function isNative(file: string): boolean {
  let fd: number | null = null;
  try {
    if (!statSync(file).isFile()) return false;
    fd = openSync(file, 'r');
    const head = Buffer.alloc(4);
    if (readSync(fd, head, 0, 4, 0) !== 4) return false;
    return [0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xcafebabf, 0xfeedfacf, 0xfeedface].includes(head.readUInt32BE(0));
  } catch { return false; }
  finally { if (fd !== null) closeSync(fd); }
}

export function nativeCodex(command: string, arch: string = process.arch): NativeCodex | null {
  const file = real(command);
  const triple = arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin';
  const withTools = (program: string): NativeCodex => {
    const vendor = dirname(dirname(program));
    return { program, pathDirs: [join(vendor, 'path'), join(vendor, 'codex-path')].filter((d) => existsSync(d)) };
  };
  if (isNative(file)) return withTools(file);
  // npm: @openai/codex/bin/codex.js starts the program of the platform package
  if (basename(file) !== 'codex.js') return null;
  const pkg = dirname(dirname(file));
  const platform = `codex-darwin-${arch === 'x64' ? 'x64' : 'arm64'}`;
  const roots = [join(pkg, 'node_modules', '@openai', platform), join(dirname(pkg), platform), pkg];
  for (const root of roots) {
    for (const inner of [['bin', 'codex'], ['codex', 'codex']]) {
      const program = join(root, 'vendor', triple, ...inner);
      if (isNative(program)) return withTools(real(program));
    }
  }
  return null;
}
