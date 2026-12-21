import { act, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { rooted, typed, unmountRoots } from "../test/dom.ts";
import type { Permission } from "./outline.ts";
import { PermissionOutline } from "./PermissionOutline.tsx";

/** The outline on its own, holding what it is told and what it last sent. */
const mount = async (
  start: ReadonlyArray<Permission> = [],
  blocked: (id: Permission) => string | null = () => null,
) => {
  const sent: Array<ReadonlyArray<Permission>> = [];
  function Harness() {
    const [held, setHeld] = useState<ReadonlySet<Permission>>(() => new Set(start));
    return (
      <PermissionOutline
        label="Permissions"
        held={held}
        blocked={blocked}
        onChange={(next) => {
          sent.push([...next].toSorted());
          setHeld(next);
        }}
      />
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () => rooted(host).render(<Harness />));
  const row = (label: string) =>
    [...host.querySelectorAll<HTMLElement>("[role=treeitem]")].find(
      (each) =>
        each.getAttribute("aria-label")?.startsWith(`${label},`) === true ||
        each.textContent?.startsWith(label) === true,
    );
  const filter = async (text: string) => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Filter permissions"]');
    if (input === null) throw new Error("no filter");
    await typed(input, text);
  };
  const press = (key: string) =>
    act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });
  return { host, sent, row, filter, press, last: () => sent.at(-1) };
};

describe("PermissionOutline", () => {
  afterEach(async () => {
    await unmountRoots();
    document.body.innerHTML = "";
  });

  it("ticks only the rows a filter lists when their group is ticked", async () => {
    const outline = await mount();
    await outline.filter("View accounts");
    const group = outline.row("Node");
    expect(group?.getAttribute("aria-label")).toBe("Node, 0 of 1");
    await act(async () => group?.querySelector("button")?.click());
    expect(outline.last()).toEqual(["people.read"]);
    expect(outline.row("Node")?.getAttribute("aria-checked")).toBe("true");
    // Cleared, the group counts all it holds again.
    await outline.filter("");
    expect(outline.row("Node")?.getAttribute("aria-label")).toBe("Node, 1 of 10");
  });

  it("ticks with a group under a filter what a listed row includes, and shows it once cleared", async () => {
    const outline = await mount();
    await outline.filter("Send console");
    await act(async () => outline.row("Console")?.querySelector("button")?.click());
    expect(outline.last()).toEqual(["console.read", "console.send"]);
    await outline.filter("");
    expect(outline.row("Console")?.getAttribute("aria-label")).toBe("Console, 2 of 3");
  });

  it("acts on the row that holds focus, after a click on its group's box", async () => {
    const outline = await mount();
    const box = outline.row("Power")?.querySelector("button");
    if (box === undefined || box === null) throw new Error("no Power box");
    await act(async () => {
      box.focus();
      box.click();
    });
    expect(outline.last()).toEqual(["power.control", "power.update"]);
    expect(document.activeElement?.closest("[role=treeitem]")).toBe(outline.row("Power"));
    await outline.press(" ");
    expect(outline.last()).toEqual([]);
    expect(outline.sent.flat()).not.toContain("console.read");
    await outline.press("ArrowDown");
    expect(document.activeElement).toBe(outline.row("Files"));
    await outline.press(" ");
    expect(outline.last()).toEqual(["files.read", "files.write"]);
  });

  it("clears a group's box once all it may change is held, a locked row left as it is", async () => {
    const outline = await mount([], (id) => (id === "console.send" ? "Above your access." : null));
    const box = () => outline.row("Console")?.querySelector("button");
    await act(async () => box()?.click());
    expect(outline.last()).toEqual(["console.read"]);
    // Still only some of the group, and saying so: the locked row, and what brings it, were not given.
    expect(outline.row("Console")?.getAttribute("aria-label")).toBe("Console, 1 of 3");
    expect(outline.row("Console")?.getAttribute("aria-checked")).toBe("mixed");
    await act(async () => box()?.click());
    expect(outline.last()).toEqual([]);
    await act(async () => box()?.click());
    expect(outline.last()).toEqual(["console.read"]);
  });

  it("does nothing when a group's box has no row it may change", async () => {
    const outline = await mount([], (id) =>
      id.startsWith("console.") ? "Above your access." : null,
    );
    await act(async () => outline.row("Console")?.querySelector("button")?.click());
    expect(outline.sent).toEqual([]);
  });

  it("clears under a filter only the rows on show that may change", async () => {
    const outline = await mount(["members.read", "shares.manage"], (id) =>
      id === "members.manage" ? "Above your access." : null,
    );
    await outline.filter("members");
    // On show: members.read, held, and members.manage, locked. All that may change is held.
    expect(outline.row("Access")?.getAttribute("aria-label")).toBe("Access, 1 of 2");
    await act(async () => outline.row("Access")?.querySelector("button")?.click());
    expect(outline.last()).toEqual(["shares.manage"]);
  });

  it("keeps keys on the focused row after a filter change", async () => {
    const outline = await mount();
    await outline.filter("backups");
    await act(async () => outline.row("View files and backups")?.focus());
    await outline.press("End");
    expect(document.activeElement?.textContent).toContain("Delete volumes");
    await outline.press(" ");
    expect(outline.last()).toEqual(["volumes.delete"]);
    await outline.press("Home");
    expect(document.activeElement).toBe(outline.row("Files"));
  });

  it("lists the floor as rows: alone it may be ticked, beside anything else it comes along", async () => {
    const outline = await mount(["power.read"]);
    await act(async () =>
      outline.host.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]')?.click(),
    );
    const status = () => outline.row("View status and usage");
    expect(status()?.getAttribute("aria-checked")).toBe("true");
    expect(status()?.getAttribute("aria-disabled")).toBeNull();
    // The other floor permission comes with the first.
    expect(outline.row("View addresses")?.getAttribute("aria-checked")).toBe("true");
    expect(outline.row("View addresses")?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => outline.row("View console and logs")?.click());
    expect(outline.last()).toEqual(["console.read"]);
    expect(status()?.getAttribute("aria-checked")).toBe("true");
    expect(status()?.getAttribute("aria-disabled")).toBe("true");
    expect(status()?.textContent).toContain("Comes with any access here");

    await act(async () => outline.row("View console and logs")?.click());
    expect(outline.last()).toEqual([]);
    await act(async () => outline.row("View addresses")?.click());
    expect(outline.last()).toEqual(["network.read"]);
    await act(async () => outline.row("View addresses")?.click());
    expect(outline.last()).toEqual([]);
  });

  it("ticks with running commands the three it brings, and unticks it with any of them", async () => {
    const outline = await mount();
    await act(async () =>
      outline.host.querySelector<HTMLButtonElement>('[aria-label="Unfold all"]')?.click(),
    );
    const exec = () => outline.row("Run commands in the container");
    expect(exec()?.textContent).toContain("Runs anything as the server, and reads its secrets.");
    await act(async () => exec()?.click());
    expect(outline.last()).toEqual([
      "console.exec",
      "console.read",
      "console.send",
      "files.read",
      "files.write",
      "settings.read",
      "settings.write",
    ]);
    await act(async () => outline.row("Edit settings and secrets")?.click());
    expect(outline.last()).toEqual([
      "console.read",
      "console.send",
      "files.read",
      "files.write",
      "settings.read",
    ]);
    expect(exec()?.getAttribute("aria-checked")).toBe("false");
  });

  it("locks running commands where what it brings cannot be given, and says why", async () => {
    const outline = await mount(["console.send"], (id) =>
      id === "settings.write" ? "Above your access." : null,
    );
    const exec = () => outline.row("Run commands in the container");
    expect(exec()?.getAttribute("aria-disabled")).toBe("true");
    expect(exec()?.textContent).toContain("Above your access.");
    await act(async () => exec()?.click());
    expect(outline.sent).toEqual([]);
  });
});
