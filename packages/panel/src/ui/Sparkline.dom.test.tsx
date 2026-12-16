import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { rooted, unmountRoots } from "../test/dom.ts";
import { Sparkline, type Point } from "./Sparkline.tsx";

const END = 600_000;

/** The tooltip, portalled next to the chart's host rather than inside the card. */
const tip = () =>
  [...document.body.children].find(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && child.querySelector("[role=img]") === null,
  );

const touch = (target: Element, type: string, clientX: number) =>
  act(async () =>
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, clientX, pointerType: "touch", isPrimary: true }),
    ),
  );

const mount = async (points: ReadonlyArray<Point>, max = 10) => {
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <Sparkline
        lines={[{ key: "cpu", label: "CPU", tone: 1, points, format: (value) => `${value}` }]}
        max={max}
        seconds={60}
        end={END}
        live={false}
        lagMs={0}
        stepMs={2000}
        label="CPU"
        stamp={(at) => `t${at}`}
      />,
    ),
  );
  const chart = host.querySelector<HTMLElement>("[role=img]");
  if (chart === null) throw new Error("no chart");
  let box = DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 100 });
  chart.getBoundingClientRect = () => box;
  const drawn = [...host.querySelectorAll("path")].filter((path) => path.getAttribute("d"));
  const paths = drawn.map((path) => path.getAttribute("d") ?? "");
  const hoverAt = async (clientX: number) => {
    await act(async () =>
      chart.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX })),
    );
    return tip()?.textContent ?? null;
  };
  const resize = async (to: DOMRect) => {
    box = to;
    await act(async () => globalThis.dispatchEvent(new Event("resize")));
  };
  return { chart, drawn, paths, hoverAt, tip, resize };
};

afterEach(async () => {
  await unmountRoots();
  document.body.innerHTML = "";
});

describe("a sparkline", () => {
  it("draws a lone point as a dot rather than a hairline stub", async () => {
    const { drawn } = await mount([
      { at: END - 30_000, value: null },
      { at: END - 20_000, value: 5 },
      { at: END - 10_000, value: null },
    ]);
    expect(drawn).toHaveLength(1);
    const [dot] = drawn;
    expect(dot?.getAttribute("stroke-linecap")).toBe("round");
    expect(Number(dot?.getAttribute("stroke-width"))).toBeGreaterThan(1.5);
    expect(dot?.getAttribute("d")).not.toMatch(/L/u);
  });

  it("never writes NaN into a path, whatever the values or ceiling", async () => {
    for (const max of [0, -1, Number.NaN]) {
      const { paths } = await mount(
        [
          { at: END - 4000, value: 1 },
          { at: END - 2000, value: Number.NaN },
          { at: END, value: Number.POSITIVE_INFINITY },
        ],
        max,
      );
      expect(paths.join("")).not.toMatch(/NaN|Infinity/u);
    }
  });

  it("snaps the marker and tooltip to a sample and leaves gaps unmarked", async () => {
    const { chart, hoverAt } = await mount([
      { at: END - 20_000, value: 5 },
      { at: END - 18_000, value: 7 },
    ]);
    expect(await hoverAt(405)).toBe(`t${END - 20_000}CPU 5`);
    const marker = chart.querySelector("span");
    expect(marker?.style.top).toBe("50.5%");
    expect(Number.parseFloat(marker?.parentElement?.style.left ?? "")).toBeCloseTo((100 * 2) / 3);
    expect(await hoverAt(380)).toBe(`t${END - 22_000}CPU –`);
    expect(chart.querySelector("span")).toBeNull();
  });

  it("keeps its tooltip on the chart through a resize, and drops it once the pointer is off it", async () => {
    const { hoverAt, resize } = await mount([{ at: END - 20_000, value: 5 }]);
    await hoverAt(400);
    expect(tip()?.style.right).toBe(`${globalThis.innerWidth - 400 + 8}px`);
    await resize(DOMRect.fromRect({ x: 200, y: 0, width: 400, height: 100 }));
    expect(tip()?.style.left).toBe(`${400 + 8}px`);
    expect(tip()?.textContent).toContain(`t${END - 30_000}`);
    await resize(DOMRect.fromRect({ x: 500, y: 0, width: 400, height: 100 }));
    expect(tip()).toBeUndefined();
  });

  it("leaves the sample a finger was lifted from picked until a press ends elsewhere", async () => {
    const { chart } = await mount([
      { at: END - 40_000, value: 3 },
      { at: END - 20_000, value: 5 },
    ]);
    document.elementFromPoint = () => chart;
    await touch(chart, "pointerdown", 200);
    await touch(chart, "pointermove", 400);
    await touch(chart, "pointerup", 400);
    await touch(chart, "pointerleave", 400);
    expect(tip()?.textContent).toBe(`t${END - 20_000}CPU 5`);

    // A scroll that happens to start on the chart is not a pick.
    await touch(chart, "pointerdown", 200);
    expect(tip()?.textContent).toBe(`t${END - 40_000}CPU 3`);
    await touch(chart, "pointercancel", 200);
    expect(tip()?.textContent).toBe(`t${END - 20_000}CPU 5`);

    document.elementFromPoint = () => document.body;
    await act(async () => globalThis.dispatchEvent(new Event("scroll")));
    expect(tip()).toBeUndefined();
    document.elementFromPoint = () => chart;
    await act(async () => globalThis.dispatchEvent(new Event("scroll")));
    expect(tip()?.textContent).toBe(`t${END - 20_000}CPU 5`);

    await act(async () =>
      document.body.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 10, pointerType: "pen" }),
      ),
    );
    expect(tip()).toBeDefined();
    await touch(document.body, "pointerup", 10);
    expect(tip()).toBeUndefined();
  });
});
