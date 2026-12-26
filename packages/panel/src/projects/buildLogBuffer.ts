import { Builds, Terminal } from "@alloco/contract";
import * as Schema from "effect/Schema";

const LOG_PAGE_LINES = 1000;
const LOG_KEPT_LINES = 5000;

export const BuildLogBuffer = Schema.Struct({
  lines: Schema.Array(Schema.toType(Builds.BuildLogEntry)),
  trimmed: Schema.Finite,
  next: Schema.Finite,
  epoch: Schema.NullOr(Schema.String),
  done: Schema.Boolean,
  behind: Schema.Boolean,
});
export type BuildLogBuffer = typeof BuildLogBuffer.Type;

export const EMPTY_BUILD_LOG: BuildLogBuffer = {
  lines: [],
  trimmed: 0,
  next: 0,
  epoch: null,
  done: false,
  behind: false,
};

const ESCAPE = String.fromCharCode(27);
const STYLE = new RegExp(`${ESCAPE}\\[[0-9;:]*m`, "gu");

export const plainOutput = (text: string) => Terminal.keepStyles(text).replace(STYLE, "");

export const appendBuildLog = (held: BuildLogBuffer, page: Builds.BuildLog): BuildLogBuffer => {
  const kept = page.reset ? EMPTY_BUILD_LOG : held;
  if (kept === held && page.entries.length === 0 && !held.behind && held.done === page.done) {
    return held.epoch === page.epoch ? held : { ...held, epoch: page.epoch };
  }
  const fresh = page.entries.map(({ seq, text }) => ({ seq, text: Terminal.keepStyles(text) }));
  const lines = [...kept.lines, ...fresh];
  const dropped = Math.max(0, lines.length - LOG_KEPT_LINES);
  return {
    lines: lines.slice(dropped),
    trimmed: kept.trimmed + dropped,
    next: page.next,
    epoch: page.epoch,
    done: page.done,
    behind: !page.done && page.entries.length >= LOG_PAGE_LINES,
  };
};
