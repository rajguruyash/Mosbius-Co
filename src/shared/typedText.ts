/**
 * Text the app types into an agent's terminal that someone else wrote (messages, their ids, queued notes).
 *
 * A terminal obeys control characters: a carriage return presses Enter, an escape sequence can end a paste or answer a
 * prompt. Removed here, so nothing an agent writes can act on another agent's terminal as keystrokes. A carriage
 * return becomes a new line; multi-line text is pasted as one block by the caller.
 */
export function typedText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** An id safe to use as a file name and to type: letters, digits, dot, dash and underscore, never "..". */
export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..');
}
