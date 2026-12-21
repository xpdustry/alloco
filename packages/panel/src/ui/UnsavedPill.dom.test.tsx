import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { typed, until } from "../test/dom.ts";
import { UnsavedPill, useUnsaved } from "./UnsavedPill.tsx";

type Answer = (name: string) => Promise<void>;

/** A form that counts its saves, so the test can see which ones the pill reached. */
function Form({
  name,
  saves,
  answer,
}: {
  readonly name: string;
  readonly saves: string[];
  readonly answer: Answer;
}) {
  const [value, setValue] = useState("");
  const { form } = useUnsaved({
    name,
    dirty: value !== "",
    save: () => {
      saves.push(name);
      return answer(name).then(() => setValue(""));
    },
    reset: () => setValue(""),
  });
  return (
    <form {...form}>
      <input aria-label={name} value={value} onChange={(event) => setValue(event.target.value)} />
    </form>
  );
}

function Page({
  forms,
  saves,
  answer = async () => {},
}: {
  readonly forms: ReadonlyArray<string>;
  readonly saves: string[];
  readonly answer?: Answer;
}) {
  return (
    <>
      {forms.map((name) => (
        <Form key={name} name={name} saves={saves} answer={answer} />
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
    await until(() => expect(pill()).toBeNull());
    expect(saves.toSorted()).toEqual(["Backups", "Logs"]);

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

  it("freezes every form it saves until its own save is over, refused at once or not", async () => {
    const saves: string[] = [];
    const slow = Promise.withResolvers<void>();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const answer = (name: string) =>
      name === "Logs" ? slow.promise : Promise.reject(new Error("read-only"));
    await act(async () =>
      root.render(<Page forms={["Logs", "Backups"]} saves={saves} answer={answer} />),
    );
    await type("Logs", "debug");
    await type("Backups", "9");
    const frozen = () => [...document.querySelectorAll("form")].map((form) => form.inert);
    await press("Save");
    expect(saves).toEqual(["Logs"]);
    expect(frozen()).toEqual([true, true]);
    await act(async () => slow.resolve());
    await until(() => expect(saves).toEqual(["Logs", "Backups"]));
    await until(() => expect(frozen()).toEqual([false, false]));
    // The refused edit stays, to save again or discard.
    expect(pill()?.querySelectorAll("button:disabled")).toHaveLength(0);
    await press("Discard");
    expect(pill()).toBeNull();
    await act(async () => root.unmount());
  });
});
