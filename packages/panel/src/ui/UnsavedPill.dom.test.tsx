import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { typed } from "../test/dom.ts";
import { UnsavedPill, useUnsaved } from "./UnsavedPill.tsx";

/** A form that counts its saves, so the test can see which ones the pill reached. */
function Form({ name, saves }: { readonly name: string; readonly saves: string[] }) {
  const [value, setValue] = useState("");
  useUnsaved({
    dirty: value !== "",
    save: () => {
      saves.push(name);
      setValue("");
    },
    reset: () => setValue(""),
  });
  return (
    <input aria-label={name} value={value} onChange={(event) => setValue(event.target.value)} />
  );
}

function Page({
  forms,
  saves,
}: {
  readonly forms: ReadonlyArray<string>;
  readonly saves: string[];
}) {
  return (
    <>
      {forms.map((name) => (
        <Form key={name} name={name} saves={saves} />
      ))}
      <UnsavedPill />
    </>
  );
}

const type = async (label: string, text: string) => {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (input === null) throw new Error(`no ${label}`);
  await typed(input, text);
};

const pill = () => document.querySelector("[data-unsaved-pill]:not([inert])");
const press = async (name: string) => {
  const button = [...(pill()?.querySelectorAll("button") ?? [])].find(
    (each) => each.textContent?.trim() === name,
  );
  await act(async () => button?.click());
};

describe("UnsavedPill", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps every dirty form and saves them all", async () => {
    const saves: string[] = [];
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<Page forms={["Logs", "Backups"]} saves={saves} />));
    expect(pill()).toBeNull();

    await type("Logs", "debug");
    await type("Backups", "9");
    await type("Logs", "");
    // Cleaning one form leaves the other one's changes held.
    expect(pill()).not.toBeNull();

    await type("Logs", "info");
    await press("Save");
    expect(saves.toSorted()).toEqual(["Backups", "Logs"]);
    expect(pill()).toBeNull();

    await type("Logs", "warn");
    await type("Backups", "3");
    // A form that leaves takes only its own changes along.
    await act(async () => root.render(<Page forms={["Backups"]} saves={saves} />));
    expect(pill()).not.toBeNull();
    await press("Discard");
    expect(pill()).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Backups"]')?.value).toBe("");
    await act(async () => root.unmount());
  });
});
