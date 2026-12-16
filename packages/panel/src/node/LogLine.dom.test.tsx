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
    annotations: JSON.parse('{"worker":"build","reason":null}'),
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
  expect(host.textContent).toContain("Unset");
  expect(host.textContent).not.toContain(raw);
  expect(host.querySelector('[aria-label="Copy log line as JSON" i]')).not.toBeNull();
});
