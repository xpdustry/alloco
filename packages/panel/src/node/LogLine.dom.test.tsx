import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";

import { press, until } from "../test/dom.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { LogLine } from "./LogLine.tsx";

it("keeps the exact severity and trace context without repeating the raw line", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const fields = {
    level: "FATAL",
    message: "Worker stopped",
    annotations: JSON.parse('{"worker":"build","reason":null,"retried":false,"attempt":0}'),
  };
  const raw = JSON.stringify({ ...fields, traceId: "trace-42" });
  await act(async () =>
    root.render(
      <TooltipProvider>
        <LogLine entry={{ ...fields, raw, timestamp: null, cause: null }} needle="" wrap />
      </TooltipProvider>,
    ),
  );
  const trigger = host.querySelector("button");
  expect(trigger?.textContent).toContain("FATAL");
  await press(trigger);
  await until(() =>
    expect(host.querySelector('[aria-label="Context"]')?.textContent).toContain("trace-42"),
  );
  expect(host.querySelector("p")?.textContent).toContain("FATAL");
  // Unset annotations stay in the copied line only; false and 0 still say something.
  const fieldNames = [...host.querySelectorAll("dt")].map((each) => each.textContent);
  expect(fieldNames).toEqual(["worker", "retried", "attempt", "traceId"]);
  expect(host.textContent).not.toContain("Unset");
  expect(host.textContent).not.toContain("reason");
  expect(host.textContent).not.toContain(raw);
  expect(host.querySelector('[aria-label="Copy log line as JSON" i]')).not.toBeNull();
});

it("says when a line was logged once, revealing the exact instant on press", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const timestamp = "2026-12-16T21:31:46.533Z";
  const fields = { level: "ERROR", message: "boom", annotations: {} };
  const raw = JSON.stringify({ ...fields, timestamp });
  await act(async () =>
    root.render(
      <TooltipProvider>
        <LogLine entry={{ ...fields, raw, timestamp, cause: null }} needle="" wrap />
      </TooltipProvider>,
    ),
  );
  await press(host.querySelector("button"));
  await until(() => expect(host.querySelector("p")?.textContent).toMatch(/^ERRORLogged /u));
  const header = host.querySelector("p");
  expect(header?.textContent).not.toContain(timestamp);
  expect(header?.querySelector("time")?.getAttribute("dateTime")).toBe(timestamp);
  await press(header?.querySelector("button") ?? null);
  await until(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(timestamp),
  );
  // The copy button follows the header text, which no longer pushes it to the far edge.
  expect(header?.classList.contains("flex-1")).toBe(false);
  expect(header?.parentElement?.lastElementChild?.outerHTML).toMatch(/copy log line/iu);
});
