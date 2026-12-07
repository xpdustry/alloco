import { useSyncExternalStore } from "react";

interface Said {
  readonly id: number;
  readonly text: string;
  readonly at: number;
}

const KEPT = 5;
/** Several views of one thing (two badges of the same server) report the same change in one commit. */
const REPEAT_MS = 1000;

let said: ReadonlyArray<Said> = [];
let next = 0;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Reads `text` out politely through the shell's one live region. */
export const announce = (text: string) => {
  const at = Date.now();
  if (said.some((each) => each.text === text && at - each.at < REPEAT_MS)) return;
  said = [...said.slice(1 - KEPT), { id: next, text, at }];
  next += 1;
  for (const listener of listeners) listener();
};

export function Announcer() {
  const shown = useSyncExternalStore(subscribe, () => said);
  return (
    <div aria-live="polite" className="sr-only">
      {shown.map((each) => (
        <p key={each.id}>{each.text}</p>
      ))}
    </div>
  );
}
