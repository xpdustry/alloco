/**
 * Domains a node admin approved for an organisation: its claims of them are verified without proof.
 *
 * An entry is an exact hostname (`example.org`, approving that name alone) or a wildcard suffix
 * (`*.example.org`, approving every name beneath `example.org` at any depth, but not
 * `example.org` itself: list both to approve both). A wildcard claim is approved when every name
 * it stands for is: `*.example.org` approves the claim `*.app.example.org`, while `example.org`
 * approves no wildcard claim.
 */

/** Most entries one organisation keeps. */
export const MAX_ENTRIES = 64;

/** Lower case, with surrounding blanks and one trailing dot dropped; international names stay as written. */
export const normalize = (input: string) => {
  const trimmed = input.trim().toLowerCase();
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
};

export const isWildcard = (entry: string) => entry.startsWith("*.");

/** Whether `entry` approves the claim of `hostname`; both are compared as `normalize` leaves them. */
export const approves = (entry: string, hostname: string) => {
  const name = normalize(hostname);
  const approved = normalize(entry);
  if (!isWildcard(approved)) return name === approved;
  const suffix = approved.slice(1);
  return name.length > suffix.length && name.endsWith(suffix);
};

/**
 * The entry approving the claim of `hostname`, `undefined` when none does: the hostname itself
 * when listed, else the longest wildcard covering it.
 */
export const approving = (entries: ReadonlyArray<string>, hostname: string) => {
  let found: string | undefined;
  for (const entry of entries.map(normalize)) {
    if (!approves(entry, hostname)) continue;
    if (!isWildcard(entry)) return entry;
    if (found === undefined || entry.length > found.length) found = entry;
  }
  return found;
};
