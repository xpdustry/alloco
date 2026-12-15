import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";

import { EntryPermissions } from "./EntryPermissions.tsx";

const mount = async (mode: string, type: "directory" | "file" | "symlink" = "file") => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () =>
    root.render(<EntryPermissions entry={{ name: "release.jar", mode, type }} />),
  );
  const trigger = host.querySelector("button");
  if (trigger === null) throw new Error("Missing permissions button");
  expect(trigger.getAttribute("aria-label")).toContain("Permissions for release.jar");
  return trigger;
};

it("shows a readable file summary and keeps the full Linux mode in details", async () => {
  const trigger = await mount("0644");
  expect(trigger.textContent).toContain("Others can read");
  expect(trigger.textContent).not.toContain("0644");
  await act(async () => trigger.click());
  const popup = document.querySelector('[data-slot="popover-content"]');
  expect(popup?.textContent).toContain("0644");
  expect(popup?.textContent).toContain("rw-r--r--");
  expect([...document.querySelectorAll("dd")].map((el) => el.textContent)).toEqual([
    "read, write",
    "read",
    "read",
  ]);
});

it("explains traverse access as entering a directory rather than running a file", async () => {
  const trigger = await mount("0755", "directory");
  expect(trigger.textContent).toContain("Others can browse");
  await act(async () => trigger.click());
  expect([...document.querySelectorAll("dd")].map((el) => el.textContent)).toEqual([
    "list, write, enter",
    "list, enter",
    "list, enter",
  ]);
});

it.each([
  ["0755", "Others can run"],
  ["0664", "Group can write"],
  ["0666", "Others can write"],
  ["0600", "Owner only"],
  ["0000", "No access"],
  ["0640", "Group can read"],
])("describes %s", async (mode, label) => {
  expect((await mount(mode)).textContent).toContain(label);
});

it("does not imply a link's permissions apply to its target", async () => {
  const trigger = await mount("0777", "symlink");
  expect(trigger.textContent).toContain("Link mode");
  await act(async () => trigger.click());
  expect(document.body.textContent).toContain("target has its own permissions");
});

it("does not claim directory write access without traversal", async () => {
  const trigger = await mount("0766", "directory");
  expect(trigger.textContent).toContain("Custom");
  await act(async () => trigger.click());
  expect(document.querySelector('[data-slot="popover-content"]')?.textContent).toContain(
    "write (requires enter)",
  );
});
