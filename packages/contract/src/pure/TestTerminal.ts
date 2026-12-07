/**
 * Hostile terminal output fixtures for tests: each case wraps surviving text with control
 * sequences alongside the expected sanitized output. Shared by node framing and panel rendering tests.
 */

const ESC = "\u001b";
const ST = `${ESC}\\`;

export interface HostileLine {
  readonly name: string;
  readonly raw: string;
  /** Expected sanitized output: visible text and SGR sequences only. */
  readonly kept: string;
}

export const HOSTILE_LINES: ReadonlyArray<HostileLine> = [
  { name: "window title (OSC 0, BEL)", raw: `a${ESC}]0;pwned${"\u0007"}b`, kept: "ab" },
  { name: "window title (OSC 2, ST)", raw: `a${ESC}]2;pwned${ST}b`, kept: "ab" },
  {
    name: "hyperlink (OSC 8)",
    raw: `see ${ESC}]8;;https://evil.example/${ST}docs${ESC}]8;;${ST} now`,
    kept: "see docs now",
  },
  { name: "clipboard write (OSC 52)", raw: `x${ESC}]52;c;cm0gLXJmIC8K${"\u0007"}y`, kept: "xy" },
  { name: "colour query (OSC 4)", raw: `${ESC}]4;1;?${ST}ok`, kept: "ok" },
  { name: "device control (DCS)", raw: `p${ESC}P+q544e${ST}q`, kept: "pq" },
  { name: "sixel image (DCS)", raw: `${ESC}Pq#0;2;0;0;0#0~~${ST}img`, kept: "img" },
  { name: "SOS, PM and APC", raw: `${ESC}Xs${ST}${ESC}^p${ST}${ESC}_a${ST}t`, kept: "t" },
  { name: "8-bit CSI erase", raw: `a\u009b2Jb`, kept: "ab" },
  { name: "8-bit OSC title", raw: `a\u009d0;pwned\u009cb`, kept: "ab" },
  { name: "8-bit DCS", raw: `a\u0090+q\u009cb`, kept: "ab" },
  { name: "8-bit SGR", raw: `\u009b31mred`, kept: `${ESC}[31mred` },
  { name: "stray C1 controls", raw: `a\u0085b\u008dc\u009cd`, kept: "abcd" },
  { name: "cursor home and erase", raw: `${ESC}[H${ESC}[2Jclean`, kept: "clean" },
  { name: "cursor up and erase line", raw: `fake${ESC}[1A${ESC}[2Kreal`, kept: "fakereal" },
  { name: "cursor position", raw: `${ESC}[10;20Hx${ESC}[5Gy`, kept: "xy" },
  { name: "hide cursor (private mode)", raw: `${ESC}[?25l${ESC}[?1049hz`, kept: "z" },
  { name: "device status report", raw: `${ESC}[6n${ESC}[cq`, kept: "q" },
  { name: "private SGR-like", raw: `${ESC}[>4;2mx`, kept: "x" },
  { name: "SGR with intermediate", raw: `${ESC}[1 mx`, kept: "x" },
  { name: "reset and save cursor", raw: `${ESC}c${ESC}7a${ESC}8b`, kept: "ab" },
  { name: "charset switch", raw: `${ESC}(0lqk${ESC}(B`, kept: "lqk" },
  { name: "keypad mode", raw: `${ESC}=${ESC}>k`, kept: "k" },
  {
    name: "C0 controls",
    raw: `a\u0007b\u0008c\rd\u000be\u000cf\u007fg\u0000h`,
    kept: "abcdefgh",
  },
  { name: "tab", raw: "a\tb", kept: "a\tb" },
  { name: "lone escape at the end", raw: `end${ESC}`, kept: "end" },
  { name: "CSI cut short at the end", raw: `cut${ESC}[31`, kept: "cut" },
  { name: "CSI cut short by the next", raw: `${ESC}[31${ESC}[1mbold`, kept: `${ESC}[1mbold` },
  { name: "OSC cut short by the next", raw: `${ESC}]0;t${ESC}[32mok`, kept: `${ESC}[32mok` },
  { name: "stray ST", raw: `a${ST}b`, kept: "ab" },
  {
    name: "colours and styles",
    raw: `${ESC}[1;3;4;9m${ESC}[38;5;196mred${ESC}[48;2;0;0;255mblue${ESC}[0m`,
    kept: `${ESC}[1;3;4;9m${ESC}[38;5;196mred${ESC}[48;2;0;0;255mblue${ESC}[0m`,
  },
  { name: "bare reset", raw: `${ESC}[mplain`, kept: `${ESC}[mplain` },
  {
    name: "title hidden in colours",
    raw: `${ESC}[31m${ESC}]0;pwned${"\u0007"}red${ESC}[0m`,
    kept: `${ESC}[31mred${ESC}[0m`,
  },
];

/** Returns whether `text` contains any control characters outside tabs and SGR sequences. */
export const obeyable = (text: string) =>
  // oxlint-disable-next-line no-control-regex -- terminal escapes are control characters by definition.
  /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/u.test(text.replaceAll(/\u001b\[[0-9;:]*m/gu, ""));
