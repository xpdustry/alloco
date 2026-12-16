import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import { STALE_MS, useRecent } from "./freshness.ts";

function Probe({ sample }: { readonly sample: string | null }) {
  return useRecent(sample) ? "fresh" : "stale";
}

const seen = () => document.body.textContent === "fresh";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await unmountRoots();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("a sample's freshness", () => {
  it("lasts 15 s from when it arrived, whatever the browser clock says", async () => {
    vi.setSystemTime(Date.UTC(2030, 0, 1));
    const root = rooted(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<Probe sample="2026-12-10T12:00:00.000Z" />));
    expect(seen()).toBe(true);
    await act(async () => vi.advanceTimersByTime(STALE_MS - 1));
    expect(seen()).toBe(true);
    await act(async () => vi.advanceTimersByTime(1));
    expect(seen()).toBe(false);
  });

  it("starts over with each newer sample and is never fresh without one", async () => {
    const root = rooted(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<Probe sample="a" />));
    await act(async () => vi.advanceTimersByTime(10_000));
    await act(async () => root.render(<Probe sample="b" />));
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(seen()).toBe(true);
    await act(async () => root.render(<Probe sample={null} />));
    expect(seen()).toBe(false);
  });
});
