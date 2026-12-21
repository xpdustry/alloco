import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { press, rooted, typed, unmountRoots } from "../test/dom.ts";
import { ValueList } from "./ValueList.tsx";

const mount = async (start: ReadonlyArray<string>, max?: number) => {
  const changed = vi.fn<(values: ReadonlyArray<string>) => void>();
  function Harness() {
    const [values, setValues] = useState(start);
    return (
      <ValueList
        label="Resolvers"
        noun="resolver"
        {...(max === undefined ? {} : { max })}
        values={values}
        onChange={(next) => {
          changed(next);
          setValues(next);
        }}
      />
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () => rooted(host).render(<Harness />));
  const inputs = () => [...host.querySelectorAll("input")];
  return {
    changed,
    inputs,
    rows: () => inputs().map((input) => input.value),
    remove: (row: number) => host.querySelector(`[aria-label="Remove resolver ${row}"]`),
    add: () =>
      [...host.querySelectorAll("button")].find((each) => each.textContent === "Add resolver"),
    text: () => host.textContent,
  };
};

const paste = async (input: HTMLInputElement | undefined, text: string) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(event, { clipboardData: { getData: () => text } });
  await act(async () => input?.dispatchEvent(event));
  return event.defaultPrevented;
};

const backspace = (input: HTMLInputElement | undefined, repeat = false) =>
  act(async () =>
    input?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, repeat }),
    ),
  );

describe("ValueList", () => {
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("makes a row of each pasted value, in place, and focuses the last", async () => {
    const list = await mount(["1.1.1.1", "", "9.9.9.9"]);
    expect(await paste(list.inputs()[1], "8.8.8.8, 8.8.4.4\n")).toBe(true);
    expect(list.rows()).toEqual(["1.1.1.1", "8.8.8.8", "8.8.4.4", "9.9.9.9"]);
    expect(document.activeElement).toBe(list.inputs()[2]);
    // One plain value is the browser's to paste.
    expect(await paste((await mount([])).inputs()[0], "8.8.8.8")).toBe(false);
  });

  it("makes a row of each line dropped, which the input alone would run together", async () => {
    const list = await mount(["1.1.1.1", ""]);
    const input = list.inputs()[1];
    if (input === undefined) throw new Error("no second row");
    const coming = new Event("beforeinput", { bubbles: true, cancelable: true });
    Object.assign(coming, { inputType: "insertFromDrop", data: "8.8.8.8\n8.8.4.4" });
    await act(async () => input.dispatchEvent(coming));
    await typed(input, "8.8.8.88.8.4.4");
    expect(list.rows()).toEqual(["1.1.1.1", "8.8.8.8", "8.8.4.4"]);
  });

  it("adds an empty row once and focuses it", async () => {
    const list = await mount(["1.1.1.1"]);
    await press(list.add());
    expect(list.rows()).toEqual(["1.1.1.1", ""]);
    expect(document.activeElement).toBe(list.inputs()[1]);
    await press(list.add());
    expect(list.rows()).toEqual(["1.1.1.1", ""]);
  });

  it("keeps the focus in the list when a row goes", async () => {
    const list = await mount(["a", "b", "c"]);
    await press(list.remove(3));
    expect(document.activeElement).toBe(list.remove(2));
    await press(list.remove(1));
    expect(list.rows()).toEqual(["b"]);
    expect(document.activeElement).toBe(list.remove(1));
    await press(list.remove(1));
    expect(list.changed).toHaveBeenLastCalledWith([]);
    expect(list.rows()).toEqual([""]);
    expect(document.activeElement).toBe(list.add());
  });

  it("goes to the empty row left alone, whose Remove is off", async () => {
    const list = await mount(["a", ""]);
    await press(list.remove(1));
    expect(list.rows()).toEqual([""]);
    expect(document.activeElement).toBe(list.inputs()[0]);
  });

  it("removes an empty row with Backspace, but not while the key is held", async () => {
    const list = await mount(["a", "b"]);
    const second = list.inputs()[1];
    if (second === undefined) throw new Error("no second row");
    await backspace(second);
    expect(list.rows()).toEqual(["a", "b"]);
    await typed(second, "");
    await backspace(second, true);
    expect(list.rows()).toEqual(["a", ""]);
    await backspace(second);
    expect(list.rows()).toEqual(["a"]);
    expect(document.activeElement).toBe(list.inputs()[0]);
  });

  it("stops adding at the limit and says why", async () => {
    const list = await mount(["a"], 2);
    expect(list.text()).not.toContain("Up to");
    await press(list.add());
    expect(list.add()?.getAttribute("aria-disabled")).toBe("true");
    expect(list.text()).toContain("Up to 2 resolvers.");
    await press(list.add());
    expect(list.rows()).toHaveLength(2);
  });
});
