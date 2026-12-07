import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RecipeVariable } from "../projects/recipeFacts.ts";
import { RecipeValueInput } from "./RecipeValueInput.tsx";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FLAG: RecipeVariable = {
  key: "ACCEPT_EULA",
  description: "Accept the EULA.",
  defaultValue: null,
  required: true,
  secret: false,
  type: "boolean",
};

const mount = async (variable: RecipeVariable, value: string) => {
  const changed = vi.fn<(value: string) => void>();
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    createRoot(host).render(
      <RecipeValueInput variable={variable} value={value} onChange={changed} />,
    ),
  );
  return { host, changed };
};

const clickBox = async (host: HTMLElement) => {
  const box = host.querySelector<HTMLElement>("[role=checkbox]");
  if (box === null) throw new Error("no checkbox");
  await act(async () => box.click());
};

describe("RecipeValueInput", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("ticks a required boolean to true and unticks it back to unset", async () => {
    const off = await mount(FLAG, "");
    expect(off.host.textContent).toContain("Accept the EULA.");
    await clickBox(off.host);
    expect(off.changed).toHaveBeenLastCalledWith("true");
    const on = await mount(FLAG, "true");
    await clickBox(on.host);
    expect(on.changed).toHaveBeenLastCalledWith("");
  });

  it("flips a boolean with a default between true and false, showing the default when unset", async () => {
    const pvp = { ...FLAG, required: false, defaultValue: "true" };
    const unset = await mount(pvp, "");
    expect(unset.host.querySelector("[role=checkbox]")?.getAttribute("aria-checked")).toBe("true");
    await clickBox(unset.host);
    expect(unset.changed).toHaveBeenLastCalledWith("false");
    const off = await mount(pvp, "false");
    await clickBox(off.host);
    expect(off.changed).toHaveBeenLastCalledWith("true");
  });

  it("asks a whole number within the recipe's bounds", async () => {
    const { host } = await mount(
      { ...FLAG, key: "SLOTS", type: "integer", min: 1, max: 20, defaultValue: "10" },
      "",
    );
    const input = host.querySelector("input");
    expect(input?.type).toBe("number");
    expect([input?.min, input?.max, input?.placeholder]).toEqual(["1", "20", "10"]);
  });
});
