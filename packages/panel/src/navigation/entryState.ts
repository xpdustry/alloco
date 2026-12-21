import { useState } from "react";

import { eyesOf } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { sessionDrafts } from "../drafts/sessionDraft.ts";
import { useMe } from "./me.ts";
import { currentEntry } from "./router.ts";

/**
 * State that belongs to a place in history rather than to the screen: what was open, how far down
 * it was scrolled. Kept per history entry and person for this tab, so Back, a reload or a return
 * from another site finds the place as it was left. The oldest places are forgotten.
 */
const entries = sessionDrafts<unknown>({ family: "entries", parse: (saved) => saved, max: 60 });

type Me = Schemas["Me"];

export const readEntry = (me: Me, id: string, name: string) =>
  entries.read(`${eyesOf(me)} ${id} ${name}`);

export const writeEntry = (me: Me, id: string, name: string, value: unknown) =>
  entries.write(`${eyesOf(me)} ${id} ${name}`, value);

/** Like useState, remembered for this history entry under `name`. `valid` checks what was saved. */
export const useEntryState = <T>(
  name: string,
  initial: () => T,
  valid: (saved: unknown) => saved is T,
) => {
  const me = useMe();
  const [id] = useState(() => currentEntry().id);
  const [value, setValue] = useState(() => {
    const saved = readEntry(me, id, name);
    return valid(saved) ? saved : initial();
  });
  const set = (next: T) => {
    setValue(next);
    writeEntry(me, id, name, next);
  };
  return [value, set] as const;
};
