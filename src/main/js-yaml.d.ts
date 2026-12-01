/** The parts of js-yaml the app uses (it ships no types of its own). */
declare module 'js-yaml' {
  export function load(text: string, options?: { json?: boolean }): unknown;
  export function dump(value: unknown, options?: { lineWidth?: number; noRefs?: boolean }): string;
}
