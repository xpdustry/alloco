import { useEffect, useState } from "react";

/** How long after the newest sample arrives the cards keep calling it current. */
export const STALE_MS = 15_000;

/**
 * Whether `key` (the newest sample) arrived within the last `ms`, timed by when this browser saw
 * it change rather than by the sample's own time, so a skewed browser clock cannot blank it.
 */
export const useRecent = (key: string | null, ms = STALE_MS) => {
  const [expired, setExpired] = useState<string | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- marks the newest sample stale once no newer one has arrived for `ms`, which only a timer can know.
  useEffect(() => {
    if (key === null) return;
    const timer = setTimeout(() => setExpired(key), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return key !== null && expired !== key;
};
