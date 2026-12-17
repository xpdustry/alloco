import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { budgetOf, type BudgetDraft } from "./budget.ts";
import { BudgetFields } from "./BudgetFields.tsx";

it("keeps the previous amount per resource without sending it as an active limit", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let draft: BudgetDraft = { cpuMillis: "3.25", memoryMiB: "6", diskMiB: null };
  const render = () =>
    root.render(
      <BudgetFields
        draft={draft}
        onChange={(next) => {
          draft = next;
          render();
        }}
      />,
    );
  const fields = () => Array.from(host.querySelectorAll<HTMLInputElement>("input[type=number]"));
  const toggle = async (index: number) =>
    act(async () => {
      const control = host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[index];
      if (!control) throw new Error("Missing limit control");
      control.click();
    });
  try {
    await act(async () => render());
    const cpu = host.querySelector('input[type="range"]');
    expect(fields()[2]?.placeholder).toBe("∞");
    await toggle(0);
    await toggle(1);
    expect(fields().map((field) => [field.value, field.disabled])).toEqual([
      ["3.25", true],
      ["6", true],
      ["", true],
    ]);
    expect(cpu?.getAttribute("aria-valuetext")).toBe("Unlimited");
    expect(budgetOf(draft)).toEqual({ cpuMillis: null, memoryMiB: null, diskMiB: null });
    await toggle(0);
    await toggle(1);
    await toggle(2);
    expect(cpu?.getAttribute("aria-valuetext")).toBe("3.25 cores");
    expect(budgetOf(draft)).toEqual({ cpuMillis: 3250, memoryMiB: 6144, diskMiB: 102400 });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
