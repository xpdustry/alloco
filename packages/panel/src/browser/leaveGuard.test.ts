import { assert, describe, it } from "@effect/vitest";

import { createHistoryRouter } from "./historyRouter.ts";
import { createLeaveGuard } from "./leaveGuard.ts";
import { testHistory } from "./TestHistory.ts";

const FILES = "/units/unt_1/files";

const open = () => {
  const browser = testHistory("/");
  const router = createHistoryRouter(browser.host);
  router.navigate(FILES);
  let settling = () => {};
  const guard = createLeaveGuard(router, (action) => {
    settling = action;
  });
  const asked: Array<string> = [];
  const hold = (name: string) => guard.hold(() => asked.push(name));
  return { browser, router, guard, asked, hold, settle: () => settling() };
};

describe("leaveGuard", () => {
  it("keeps holding for one form after the other is saved", () => {
    const { router, asked, hold } = open();
    const saved = hold("name");
    const second = hold("limits");
    saved();
    router.navigate("/settings");
    assert.deepStrictEqual(asked, ["limits"]);
    assert.strictEqual(router.getSnapshot(), FILES);
    second();
    assert.strictEqual(router.getSnapshot(), "/settings", "nothing is left to ask about");
  });

  it("asks about each form in turn, and leaves once both are let go", () => {
    const { router, guard, asked, hold } = open();
    hold("name");
    hold("limits");
    router.navigate("/settings");
    guard.release();
    assert.deepStrictEqual(asked, ["name", "limits"]);
    assert.strictEqual(router.getSnapshot(), FILES);
    guard.release();
    assert.strictEqual(router.getSnapshot(), "/settings");
  });

  it("asks about both again after someone stays at the second", () => {
    const { router, guard, asked, hold } = open();
    hold("name");
    hold("limits");
    router.navigate("/settings");
    guard.release();
    guard.stay();
    router.navigate("/settings");
    assert.deepStrictEqual(asked, ["name", "limits", "name"]);
    assert.strictEqual(router.getSnapshot(), FILES);
  });

  it("answers a step inside the page, and goes on holding", () => {
    const { router, guard, asked, hold } = open();
    const answers: Array<boolean> = [];
    hold("file");
    guard.mayLeave((leave) => answers.push(leave));
    guard.stay();
    guard.mayLeave((leave) => answers.push(leave));
    guard.release();
    assert.deepStrictEqual(answers, [false, true]);
    router.navigate("/");
    assert.deepStrictEqual(asked, ["file", "file", "file"]);
    assert.strictEqual(router.getSnapshot(), FILES);
  });

  it("goes back when changes are discarded while the dialog still listens for Back", () => {
    const { browser, router, guard, asked, hold } = open();
    hold("file");
    browser.pressBack();
    assert.deepStrictEqual([asked, browser.path()], [["file"], FILES]);

    let dismissed = 0;
    const closed = router.holdBack(() => {
      dismissed += 1;
    });
    guard.release();
    browser.land();
    closed();
    assert.strictEqual(dismissed, 0);
    assert.deepStrictEqual([router.getSnapshot(), browser.path()], ["/", "/"]);
  });

  it("closes the dialog when someone presses Back in it, and holds the next Back", () => {
    const { browser, router, guard, asked, hold } = open();
    hold("file");
    browser.pressBack();
    const closed = router.holdBack(() => guard.stay());
    browser.pressBack();
    closed();
    assert.strictEqual(browser.path(), FILES);
    browser.pressBack();
    assert.deepStrictEqual(asked, ["file", "file"]);
    assert.strictEqual(browser.path(), FILES);
  });

  it("waits for what was just typed to say whether anything is unsaved", () => {
    const { router, guard, asked, hold, settle } = open();
    guard.brace();
    router.navigate("/settings");
    assert.strictEqual(router.getSnapshot(), FILES);
    const saved = hold("name");
    settle();
    assert.deepStrictEqual(asked, ["name"]);
    guard.stay();
    saved();

    guard.brace();
    router.navigate("/settings");
    settle();
    assert.strictEqual(router.getSnapshot(), "/settings", "nothing turned out to be unsaved");
  });

  it("goes on holding for a form that outlives leaving a deleted server", () => {
    const { router, asked, hold } = open();
    hold("name");
    router.navigate("/settings");
    router.leave((place) => place.startsWith("/units"), "/", { unguarded: true });
    router.navigate("/people");
    assert.deepStrictEqual(asked, ["name", "name"]);
    assert.notStrictEqual(router.getSnapshot(), "/people");
  });

  it("goes on waiting for what was just typed after leaving a deleted server", () => {
    const { browser, router, guard, asked, hold, settle } = open();
    guard.brace();
    router.leave((place) => place.startsWith("/units"), "/", { unguarded: true });
    browser.land();
    assert.strictEqual(router.getSnapshot(), "/");
    guard.brace();
    router.navigate("/settings");
    assert.strictEqual(router.getSnapshot(), "/");
    hold("name");
    settle();
    assert.deepStrictEqual(asked, ["name"]);
  });

  it("asks no other form about a step that leaving a deleted server dropped", () => {
    const { router, asked, hold } = open();
    const first = hold("name");
    hold("limits");
    router.navigate("/settings");
    router.leave((place) => place.startsWith("/units"), "/", { unguarded: true });
    first();
    assert.deepStrictEqual(asked, ["name"]);
  });
});
