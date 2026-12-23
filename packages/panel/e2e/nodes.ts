/**
 * The fake nodes the smoke runs against: one per worker, from `ALLOCO_E2E_PORT` (4180) up, so a
 * flow never sees what another changes meanwhile. Another port moves them where a node already listens.
 */
const PORT = Number(process.env["ALLOCO_E2E_PORT"] ?? 4180);

export const WORKERS = 3;

/** The node worker `index` (Playwright's `parallelIndex`) signs in to and changes. */
export const nodeOf = (index: number) => ({
  port: PORT + index,
  url: `http://127.0.0.1:${PORT + index}`,
});

/**
 * A node as full as a real one, which no flow changes: thirty running servers, each with a reading
 * every two seconds. What the panel does per server shows here and nowhere else.
 */
export const BUSY = nodeOf(WORKERS);

/**
 * As full as the busy node, and changed by one test only, one screen at a time: what the panel
 * reads again while servers restart around it.
 */
export const LIVELY = nodeOf(WORKERS + 1);
