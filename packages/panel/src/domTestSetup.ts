import { afterAll, beforeEach, vi } from "vitest";

declare global {
  // React reads this global to know it runs under a test; set directly so vi.unstubAllGlobals() never clears it.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Files share their worker's DOM (`isolate: false`), and this runs before each: every file starts
// at `/` on an empty page and storage, with real timers and its own copy of the panel's modules,
// whatever ran before it. Their state outlives a file otherwise: a fake timer dropped with the
// capability batcher's flush still pending left every later file's checks unsent, and a page left
// at an organisation's URL read it. React and the libraries stay loaded, which is what isolating
// cost.
vi.resetModules();
history.replaceState(null, "", "/");
delete document.documentElement.dataset["shell"];
document.body.replaceChildren();
localStorage.clear();
sessionStorage.clear();
vi.useRealTimers();

// A root a test leaves mounted outlives it: emptying the page does not stop it, and its listeners
// answer later tests' focus and clicks, in this file or the next. Each test unmounts what it mounts.
const hosts = new Set<Node>();
const collect = (records: ReadonlyArray<MutationRecord>) => {
  for (const record of records) for (const node of record.addedNodes) hosts.add(node);
};
const added = new MutationObserver(collect);
added.observe(document.body, { childList: true });

const mounted = (host: Node) =>
  Object.entries(host).some(
    ([key, value]) => key.startsWith("__reactContainer$") && value !== null,
  );

// Registered first, so it runs last: after the test's own afterEach and onTestFinished cleanups.
beforeEach(({ onTestFinished }) =>
  onTestFinished(() => {
    collect(added.takeRecords());
    const left = [...hosts].filter(mounted).length;
    hosts.clear();
    if (left > 0) throw new Error(`${left} React root(s) left mounted: unmount each in the test`);
  }),
);

afterAll(() => added.disconnect());
