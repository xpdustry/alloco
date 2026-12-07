export type DiffLine =
  | {
      readonly kind: "same";
      readonly text: string;
      readonly before: number;
      readonly after: number;
    }
  | { readonly kind: "removed"; readonly text: string; readonly before: number }
  | { readonly kind: "added"; readonly text: string; readonly after: number };

export type DiffPart =
  | { readonly kind: "lines"; readonly start: number; readonly lines: ReadonlyArray<DiffLine> }
  | { readonly kind: "folded"; readonly start: number; readonly count: number };

export const lineKey = (line: DiffLine) =>
  line.kind === "added" ? `+${line.after}` : `${line.kind === "removed" ? "-" : "="}${line.before}`;

/** Cap Myers search edits; beyond this threshold, render the full replacement instead. */
const MAX_EDITS = 2000;

const linesOf = (text: string): ReadonlyArray<string> =>
  text === "" ? [] : text.replace(/\n$/u, "").split("\n");

type Step = "same" | "removed" | "added";

const at = (row: Int32Array, k: number, d: number) => row[k + d] ?? 0;

/** Furthest x reached per diagonal k (offset by k + d); returns null if edits exceed MAX_EDITS. */
const traceOf = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<Int32Array> | null => {
  const trace: Array<Int32Array> = [];
  let previous = new Int32Array(1);
  for (let d = 0; d <= Math.min(a.length + b.length, MAX_EDITS); d += 1) {
    const row = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && at(previous, k - 1, d - 1) < at(previous, k + 1, d - 1));
      let x = d === 0 ? 0 : down ? at(previous, k + 1, d - 1) : at(previous, k - 1, d - 1) + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      row[k + d] = x;
      if (x >= a.length && y >= b.length) return [...trace, row];
    }
    trace.push(row);
    previous = row;
  }
  return null;
};

const stepsOf = (trace: ReadonlyArray<Int32Array>, n: number, m: number) => {
  const steps: Array<Step> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const previous = trace[d - 1] ?? new Int32Array(0);
    const k = x - y;
    const down = k === -d || (k !== d && at(previous, k - 1, d - 1) < at(previous, k + 1, d - 1));
    const fromX = at(previous, down ? k + 1 : k - 1, d - 1);
    const startX = down ? fromX : fromX + 1;
    for (; x > startX; x -= 1) steps.push("same");
    steps.push(down ? "added" : "removed");
    x = fromX;
    y = fromX - (down ? k + 1 : k - 1);
  }
  for (; x > 0; x -= 1) steps.push("same");
  return steps.reverse();
};

const linesOfSteps = (
  steps: ReadonlyArray<Step>,
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<DiffLine> => {
  let before = 0;
  let after = 0;
  return steps.map((step): DiffLine => {
    if (step === "removed") {
      before += 1;
      return { kind: "removed", text: a[before - 1] ?? "", before };
    }
    after += 1;
    if (step === "added") return { kind: "added", text: b[after - 1] ?? "", after };
    before += 1;
    return { kind: "same", text: b[after - 1] ?? "", before, after };
  });
};

export const diffLines = (before: string, after: string): ReadonlyArray<DiffLine> => {
  const a = linesOf(before);
  const b = linesOf(after);
  const trace = traceOf(a, b);
  const steps: ReadonlyArray<Step> =
    trace === null
      ? [...a.map((): Step => "removed"), ...b.map((): Step => "added")]
      : stepsOf(trace, a.length, b.length);
  return linesOfSteps(steps, a, b);
};

export const finalNewlineChange = (before: string, after: string): "added" | "removed" | null => {
  const had = before.endsWith("\n");
  const has = after.endsWith("\n");
  if (had === has) return null;
  return has ? "added" : "removed";
};

export const countsOf = (lines: ReadonlyArray<DiffLine>) => ({
  added: lines.filter((line) => line.kind === "added").length,
  removed: lines.filter((line) => line.kind === "removed").length,
});

export const partsOf = (lines: ReadonlyArray<DiffLine>, context = 3): ReadonlyArray<DiffPart> => {
  const near = lines.map(() => false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let at = Math.max(0, index - context); at <= index + context; at += 1) near[at] = true;
  });
  const parts: Array<DiffPart> = [];
  let shown: Array<DiffLine> = [];
  let folded = 0;
  lines.forEach((line, index) => {
    if (near[index] === true) {
      if (folded > 0) parts.push({ kind: "folded", start: index - folded, count: folded });
      folded = 0;
      shown.push(line);
      return;
    }
    if (shown.length > 0) parts.push({ kind: "lines", start: index - shown.length, lines: shown });
    shown = [];
    folded += 1;
  });
  const end = lines.length;
  if (shown.length > 0) parts.push({ kind: "lines", start: end - shown.length, lines: shown });
  if (folded > 0) parts.push({ kind: "folded", start: end - folded, count: folded });
  return parts;
};
