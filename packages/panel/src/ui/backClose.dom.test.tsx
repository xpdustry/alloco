import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";

import { useBackDismiss } from "../navigation/router.ts";

it("answers every Back while the overlay stays open, such as after Keep editing", async () => {
  const armed: Array<EventTarget> = [];
  class FakeCloseWatcher extends EventTarget {
    constructor() {
      super();
      armed.push(this);
    }
    destroy() {
      armed.splice(armed.indexOf(this), 1);
    }
  }
  vi.stubGlobal("CloseWatcher", FakeCloseWatcher);
  /** A watcher ends with the first request it answers. */
  const back = () => act(async () => armed.pop()?.dispatchEvent(new Event("close")));
  let asked = 0;
  function Overlay({ open }: { readonly open: boolean }) {
    useBackDismiss(open, () => {
      asked += 1;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<Overlay open />));
  await back();
  await back();
  expect(asked).toBe(2);
  await act(async () => root.render(<Overlay open={false} />));
  expect(armed).toHaveLength(0);
});
