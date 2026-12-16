import { Bytes } from "@alloco/contract/pure";
import { act, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import type { ProjectPulse, SortKey } from "../units/telemetry.ts";
import { PulseStrip } from "./ProjectPulse.tsx";

const PULSE: ProjectPulse = {
  active: 2,
  reporting: 2,
  reportingRate: 2,
  cpu: { used: 4.2, held: 14 },
  memory: { used: 7.9 * Bytes.GiB, held: 13.5 * Bytes.GiB },
  rate: { rxBytesPerSec: 1.8 * Bytes.MiB, txBytesPerSec: 1.4 * Bytes.MiB },
};

function Strip() {
  const [sort, setSort] = useState<SortKey | null>(null);
  return <PulseStrip pulse={PULSE} sort={sort} onSort={setSort} />;
}

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = rooted(host);
  await act(async () => root.render(<Strip />));
  return host;
};

const pressed = (host: HTMLElement) =>
  [...host.querySelectorAll('button[aria-pressed="true"]')].map((each) => each.textContent);

describe("PulseStrip", () => {
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("sums the project up in three cards", async () => {
    const host = await mount();
    const text = host.textContent ?? "";
    expect(text).toContain("30%");
    expect(text).toContain("4.2 / 14 cores");
    expect(text).toContain("59%");
    expect(text).toContain("7.9 / 13.5 GiB");
    expect(text).toContain("3.2 MiB/s");
    expect(text).toContain("1.8 MiB/s");
    expect(text).toContain("1.4 MiB/s");
  });

  it("sorts by a card until it is pressed again", async () => {
    const host = await mount();
    const [cpu, memory] = host.querySelectorAll("button");
    await act(async () => cpu?.click());
    expect(pressed(host)).toHaveLength(1);
    expect(pressed(host)[0]).toContain("CPU");
    await act(async () => memory?.click());
    expect(pressed(host)[0]).toContain("Memory");
    await act(async () => memory?.click());
    expect(pressed(host)).toEqual([]);
  });
});
