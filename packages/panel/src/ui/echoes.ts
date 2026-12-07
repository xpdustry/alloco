/**
 * Tracks unacknowledged onChange values awaiting echo via the text prop. Android CodeMirror applies
 * typing asynchronously, so older echoes must not be treated as external edits.
 */

const MAX_ECHOES = 32;

export const emit = (pending: ReadonlyArray<string>, next: string) => [
  ...pending.slice(1 - MAX_ECHOES),
  next,
];

export const echoed = (pending: ReadonlyArray<string>, text: string) => {
  const at = pending.lastIndexOf(text);
  return at === -1 ? null : pending.slice(at + 1);
};
