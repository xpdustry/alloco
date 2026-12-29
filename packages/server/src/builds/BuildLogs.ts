/** The output of the latest builds, in memory. Older ones have the end of theirs in the journal. */
import type { Ids } from "@alloco/contract";
import { randomHex } from "@alloco/core/crypto/Crypto.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MAX_BUILDS = 8;
const MAX_CHARS = 2 * 1024 * 1024;
/** What a line costs beside its text, so that empty ones count too. */
const LINE_COST = 64;
const PAGE = 1000;

interface Kept {
  /** How many lines from the first on are gone. */
  dropped: number;
  size: number;
  readonly lines: Array<string>;
}

/** Up to a page of the lines after number `after`; the first line is number 1. */
export const pageOf = (
  { lines, dropped }: Pick<Kept, "dropped"> & { readonly lines: ReadonlyArray<string> },
  after: number,
) => {
  const from = Math.max(after, dropped);
  const entries = lines
    .slice(from - dropped, from - dropped + PAGE)
    .map((text, index) => ({ seq: from + index + 1, text }));
  const next = entries.at(-1)?.seq ?? after;
  return { entries, next, hasMore: dropped + lines.length > next };
};

const make = Effect.sync(() => {
  // In the order builds were last written to.
  const builds = new Map<Ids.BuildId, Kept>();
  return {
    /** Line numbers count from the start of this process: a client that has another epoch starts over. */
    epoch: `live-${randomHex(8)}`,
    append: (build: Ids.BuildId, lines: ReadonlyArray<MaskedText>) =>
      Effect.sync(() => {
        const kept = builds.get(build) ?? { dropped: 0, size: 0, lines: [] };
        builds.delete(build);
        builds.set(build, kept);
        kept.lines.push(...lines);
        for (const line of lines) kept.size += line.length + LINE_COST;
        let old = 0;
        for (; kept.size > MAX_CHARS; old += 1) {
          kept.size -= (kept.lines[old]?.length ?? 0) + LINE_COST;
        }
        kept.lines.splice(0, old);
        kept.dropped += old;
        const [oldest] = builds.keys();
        if (builds.size > MAX_BUILDS && oldest !== undefined) builds.delete(oldest);
      }),
    read: (build: Ids.BuildId) => Effect.sync(() => builds.get(build)),
  };
});

export class BuildLogs extends Context.Service<BuildLogs>()("alloco/builds/BuildLogs", { make }) {}

export const layer = Layer.effect(BuildLogs, make);
