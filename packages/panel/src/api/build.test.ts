import { describe, expect, it } from "vitest";

import { type ChunkHost, reloadOnMissingChunk } from "./build.ts";

const chunkHost = () => {
  const page = new EventTarget();
  const state = { now: 50_000, last: 0, reloads: 0 };
  const host: ChunkHost = {
    page,
    last: { get: () => state.last, set: (at) => (state.last = at) },
    now: () => state.now,
    reload: () => (state.reloads += 1),
  };
  const missing = () => page.dispatchEvent(new Event("vite:preloadError"));
  return { host, state, missing };
};

describe("a page outliving its build", () => {
  it("reloads when a lazy screen's chunk is gone, once per gap so a broken build cannot loop", () => {
    const { host, state, missing } = chunkHost();
    reloadOnMissingChunk(host);
    missing();
    expect(state.reloads).toBe(1);
    // The reloaded page still misses it: the build itself lacks the chunk.
    state.now += 2000;
    missing();
    expect(state.reloads).toBe(1);
    state.now += 60_000;
    missing();
    expect(state.reloads).toBe(2);
  });
});
