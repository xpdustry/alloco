import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import type { LogLook } from "./LogView.tsx";

let look: LogLook | undefined;

/** A fresh copy of the module, so one test's session toggles never leak into the next. */
const mount = async () => {
  const { useLogLook } = await import("./LogView.tsx");
  function Probe() {
    look = useLogLook();
    return null;
  }
  const root = rooted(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Probe />));
};

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

afterEach(async () => {
  await unmountRoots();
  document.body.innerHTML = "";
});

describe("the log view toggles", () => {
  it("stay toggled for the session when the browser refuses to save them", async () => {
    using _refused = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await mount();
    expect(look?.wrap).toBe(false);
    await act(async () => look?.toggleWrap());
    expect(look?.wrap).toBe(true);
    await act(async () => look?.toggleWrap());
    expect(look?.wrap).toBe(false);
  });

  it("honours an explicit wrap preference", async () => {
    localStorage.setItem("alloco_console_wrap", "on");
    await mount();
    expect(look?.wrap).toBe(true);
  });

  it("follow what another tab saved", async () => {
    await mount();
    await act(async () => look?.toggleStamps());
    expect(look?.stamps).toBe(false);
    localStorage.setItem("alloco_console_timestamps", "on");
    await act(async () =>
      globalThis.dispatchEvent(new StorageEvent("storage", { key: "alloco_console_timestamps" })),
    );
    expect(look?.stamps).toBe(true);
  });
});
