/** How the console shows its lines, remembered per browser. */
import { useState } from "react";

const KEYS = {
  wrap: "alloco:console:wrap",
  stamps: "alloco:console:timestamps",
} as const;

const stored = (key: string, fallback: boolean) => {
  try {
    const value = globalThis.localStorage.getItem(key);
    return value === null ? fallback : value === "on";
  } catch {
    return fallback;
  }
};

const store = (key: string, on: boolean) => {
  try {
    globalThis.localStorage.setItem(key, on ? "on" : "off");
  } catch {}
};

const useFlag = (key: string, fallback: boolean) => {
  const [on, setOn] = useState(() => stored(key, fallback));
  return [
    on,
    () => {
      store(key, !on);
      setOn(!on);
    },
  ] as const;
};

/** Long lines scroll sideways unless wrapping is on; timestamps show unless turned off. */
export const useConsoleView = () => {
  const [wrap, toggleWrap] = useFlag(KEYS.wrap, false);
  const [stamps, toggleStamps] = useFlag(KEYS.stamps, true);
  return { wrap, stamps, toggleWrap, toggleStamps };
};
