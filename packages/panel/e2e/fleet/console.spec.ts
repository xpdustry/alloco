import { expect, type Locator, type Page, type WebSocketRoute } from "@playwright/test";

import { test } from "./harness.ts";

test.use({ actionTimeout: 5_000, contextOptions: { reducedMotion: "reduce" } });

const NEWEST = 30_000;
const WIDE = 29_500;

const lineOf = (seq: number) => ({
  seq,
  at: "2026-12-01T12:00:00.000Z",
  stream: "stdout",
  text:
    seq === WIDE ? `${"wide ".repeat(120)}needle` : `line ${seq}${seq % 7 === 0 ? " needle" : ""}`,
});

const span = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => lineOf(from + index));

/** A console with `NEWEST` lines, of which a new view gets the last thousand. */
const longConsole = async (page: Page) => {
  const reads: Array<string> = [];
  const sockets: Array<WebSocketRoute> = [];
  await page.routeWebSocket(/\/api\/units\/[^/]+\/console(?:\?|$)/u, (socket) => {
    sockets.push(socket);
    for (const line of span(NEWEST - 999, NEWEST))
      socket.send(JSON.stringify({ type: "line", ...line }));
    socket.send(JSON.stringify({ type: "ready", latestSeq: NEWEST }));
  });
  await page.route(/\/console\/output\?/u, async (route) => {
    const { searchParams } = new URL(route.request().url());
    reads.push(searchParams.toString());
    const before = Number(searchParams.get("before"));
    const lines = span(Math.max(1, before - Number(searchParams.get("limit"))), before - 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await route.fulfill({
      json: { lines, oldestSeq: lines[0]?.seq ?? null, latestSeq: NEWEST, truncated: false },
    });
  });
  let last = NEWEST;
  const print = () => {
    last += 1;
    sockets.at(-1)?.send(JSON.stringify({ type: "line", ...lineOf(last) }));
    return last;
  };
  return { reads, print };
};

const logOf = (page: Page) => page.getByRole("log", { name: "Console output" });

const lineIn = (log: Locator, seq: number) => log.locator(`[data-seq="${seq}"]`);

/** The first whole line in view, and how far below the top of the log it sits. */
const topLine = (page: Page) =>
  logOf(page).evaluate((box) => {
    const { top } = box.getBoundingClientRect();
    const row = [...box.querySelectorAll<HTMLElement>("[data-seq]")].find(
      (each) => each.getBoundingClientRect().top >= top,
    );
    return { seq: Number(row?.dataset["seq"]), at: (row?.getBoundingClientRect().top ?? 0) - top };
  });

const offsetOf = (page: Page, seq: number) =>
  logOf(page).evaluate(
    (box, wanted) =>
      (box.querySelector(`[data-seq="${wanted}"]`)?.getBoundingClientRect().top ?? NaN) -
      box.getBoundingClientRect().top,
    seq,
  );

test("loads older lines while the reader scrolls up, and holds the line they read @mobile", async ({
  page,
  node,
}) => {
  const { reads, print } = await longConsole(page);
  const { path } = await node.unit("survival");
  await page.goto(`${path}/console`);
  const log = logOf(page);
  await expect(lineIn(log, NEWEST)).toBeInViewport();
  await page.waitForTimeout(300);
  expect(reads).toEqual([]);

  await log.evaluate((box) => box.scrollTo({ top: 60 }));
  await expect.poll(() => reads.length).toBe(1);
  const held = await topLine(page);
  print();
  await expect(lineIn(log, held.seq - 1)).toBeAttached();
  await expect
    .poll(async () => Math.abs((await offsetOf(page, held.seq)) - held.at))
    .toBeLessThan(2);
  await page.waitForTimeout(400);
  expect(reads).toEqual([`before=${NEWEST - 999}&limit=1000`]);
  expect(Math.abs((await offsetOf(page, held.seq)) - held.at)).toBeLessThan(2);

  for (let pages = 2; pages <= 7; pages += 1) {
    await log.evaluate((box) => box.scrollTo({ top: 60 }));
    await expect.poll(() => reads.length).toBe(pages);
    await expect(log.getByText("Loading older lines…")).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect(lineIn(log, NEWEST + 1)).toBeInViewport();
  const newest = print();
  await expect(lineIn(log, newest)).toBeInViewport();
  await expect
    .poll(() => log.evaluate((box) => box.scrollHeight), { message: "back to the live window" })
    .toBeLessThan(5100 * 21);
});

test("scrolls sideways to a match in a line that runs off the screen @mobile", async ({
  page,
  node,
}) => {
  await longConsole(page);
  const { path } = await node.unit("survival");
  await page.goto(`${path}/console`);
  const log = logOf(page);
  await expect(lineIn(log, NEWEST)).toBeInViewport();
  await page.keyboard.press("/");
  const find = page.getByRole("textbox", { name: "Find in logs" });
  await find.fill("wide needle");
  const match = log.locator('mark[aria-current="true"]');
  await expect(match).toBeInViewport({ ratio: 1 });
  expect(await log.evaluate((box) => box.scrollLeft)).toBeGreaterThan(0);

  await find.fill("line 29501");
  await expect(match).toBeInViewport({ ratio: 1 });
  await expect(lineIn(log, WIDE + 1)).toBeInViewport();
});
