/**
 * Strips terminal control sequences from program output, keeping only printable text, tabs,
 * newlines, and SGR color/style sequences. Drops cursor moves, erases, window titles, hyperlinks,
 * clipboard writes, DCS/OSC/PM/APC strings, mode switches, and truncated sequences in both 7-bit
 * `ESC` and 8-bit C1 forms. Both the node and the panel run this filter independently.
 */

const ESC = 0x1b;
const BEL = 0x07;
const C1_ST = 0x9c;

/** Maps 8-bit C1 introducers to the second byte of their 7-bit `ESC` equivalents. */
const C1_FORMS: ReadonlyMap<number, number> = new Map([
  [0x90, 0x50], // DCS: ESC P
  [0x98, 0x58], // SOS: ESC X
  [0x9b, 0x5b], // CSI: ESC [
  [0x9d, 0x5d], // OSC: ESC ]
  [0x9e, 0x5e], // PM: ESC ^
  [0x9f, 0x5f], // APC: ESC _
]);

/** Control-string introducers (OSC, DCS, SOS, PM, APC) whose payloads are dropped through ST or BEL. */
const STRING_OPENERS: ReadonlySet<number> = new Set([0x5d, 0x50, 0x58, 0x5e, 0x5f]);

/** SGR parameter bytes: digits and separators only (no private-use markers). */
const SGR_PARAMETERS = /^[0-9;:]*$/u;

/** Treats tab and line feed as text; every other C0, DEL, and C1 code is a control instruction. */
const isControl = (code: number) =>
  (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);

/** Returns the introducer byte at `at`, normalizing 8-bit C1 forms to their 7-bit `ESC` byte. */
const introducerAt = (text: string, at: number): number | undefined => {
  const code = text.charCodeAt(at);
  if (code === ESC) return text.charCodeAt(at + 1);
  return C1_FORMS.get(code);
};

const lengthOf = (text: string, at: number) => (text.charCodeAt(at) === ESC ? 2 : 1);

/** Returns the index past a control string's ST/BEL terminator, or before the next escape. */
const endOfString = (text: string, start: number) => {
  for (let at = start; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === BEL || code === C1_ST) return at + 1;
    if (code === ESC) return text.charCodeAt(at + 1) === 0x5c ? at + 2 : at;
  }
  return text.length;
};

/** Parses a CSI starting at `start`, returning its end index and whether it is a valid SGR sequence. */
const csiAt = (text: string, start: number) => {
  let at = start;
  while (at < text.length && /[0-?]/u.test(text[at] ?? "")) at += 1;
  const parameters = text.slice(start, at);
  const intermediates = at;
  while (at < text.length && /[ -/]/u.test(text[at] ?? "")) at += 1;
  const final = text.charCodeAt(at);
  if (Number.isNaN(final) || final < 0x40 || final > 0x7e) return { end: at, sgr: null };
  const sgr = final === 0x6d && at === intermediates && SGR_PARAMETERS.test(parameters);
  return { end: at + 1, sgr: sgr ? `\u001b[${parameters}m` : null };
};

/** Skips an unrecognized `ESC` sequence through its intermediate bytes and single final byte. */
const endOfEscape = (text: string, start: number) => {
  let at = start;
  while (at < text.length && /[ -/]/u.test(text[at] ?? "")) at += 1;
  const final = text.charCodeAt(at);
  return final >= 0x30 && final <= 0x7e ? at + 1 : at;
};

/**
 * Strips all terminal control sequences from `text` except SGR styles, normalized to 7-bit form.
 * Copies plain runs whole, and returns `text` itself when it does not contain a control code.
 */
export const keepStyles = (text: string): string => {
  let kept = "";
  let run = 0;
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (!isControl(code)) {
      at += 1;
      continue;
    }
    kept += text.slice(run, at);
    const introducer = code === ESC || C1_FORMS.has(code) ? introducerAt(text, at) : undefined;
    if (introducer === undefined) {
      at += 1;
    } else {
      const body = at + lengthOf(text, at);
      if (introducer === 0x5b) {
        const csi = csiAt(text, body);
        if (csi.sgr !== null) kept += csi.sgr;
        at = csi.end;
      } else if (STRING_OPENERS.has(introducer)) {
        at = endOfString(text, body);
      } else {
        at = endOfEscape(text, body - 1);
      }
    }
    run = at;
  }
  return run === 0 ? text : kept + text.slice(run);
};
