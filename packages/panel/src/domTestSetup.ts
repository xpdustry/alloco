import { afterAll, beforeEach } from "vitest";

declare global {
  // React reads this global to know it runs under a test; set directly so vi.unstubAllGlobals() never clears it.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// A root a test leaves mounted outlives it: emptying the page does not stop it, and its listeners
// answer later tests' focus and clicks. Each test unmounts what it mounts.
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
