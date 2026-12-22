export const watchBuild = (reload: () => void) => {
  let loaded: string | undefined;
  /** Records buildId and reloads the page when the node reports a newer build. Returns true if reloading. */
  return (buildId: string) => {
    loaded ??= buildId;
    if (buildId === loaded) return false;
    reload();
    return true;
  };
};

export type BuildWatch = ReturnType<typeof watchBuild>;

export const pageBuild = watchBuild(() => globalThis.location.reload());

export interface ChunkHost {
  readonly page: Pick<EventTarget, "addEventListener">;
  /** When this tab last reloaded for a missing chunk, kept across the reload. */
  readonly last: { get: () => number; set: (at: number) => void };
  readonly now: () => number;
  readonly reload: () => void;
}

/** A chunk still missing this soon after reloading for it is missing from the build itself. */
const RELOAD_GAP_MS = 10_000;
const RELOADED_AT = "alloco.chunk-reload";

const browserChunkHost = (): ChunkHost => ({
  page: globalThis,
  last: {
    get: () => Number(globalThis.sessionStorage.getItem(RELOADED_AT) ?? 0),
    set: (at) => globalThis.sessionStorage.setItem(RELOADED_AT, String(at)),
  },
  now: () => Date.now(),
  reload: () => globalThis.location.reload(),
});

/**
 * Reloads the page when a lazy screen's chunk fails to load. The node serves only its own build's
 * hashed assets, so a page loaded before an update asks for chunks that are gone: the new build's
 * page has the screen. Never twice within `RELOAD_GAP_MS`, so a broken build cannot loop.
 */
export const reloadOnMissingChunk = (host: ChunkHost = browserChunkHost()) => {
  host.page.addEventListener("vite:preloadError", () => {
    const now = host.now();
    if (now - host.last.get() < RELOAD_GAP_MS) return;
    host.last.set(now);
    host.reload();
  });
};
