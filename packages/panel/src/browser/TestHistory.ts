import type { RouterHost } from "./historyRouter.ts";

export const testHistory = (first: string) => {
  const entries: Array<{ readonly url: string; readonly state: unknown }> = [
    { url: first, state: null },
  ];
  let at = 0;
  const listeners = new Set<(event: object) => void>();
  const steps: Array<number> = [];
  const url = () => new URL(entries[at]?.url ?? "/", "http://panel.test");
  const host: RouterHost = {
    location: {
      get pathname() {
        return url().pathname;
      },
      get search() {
        return url().search;
      },
      get hash() {
        return url().hash;
      },
    },
    history: {
      get state() {
        return entries[at]?.state ?? null;
      },
      replaceState: (state, _, to) => {
        entries[at] = { url: String(to ?? url().pathname), state };
      },
      pushState: (state, _, to) => {
        entries.splice(at + 1);
        entries.push({ url: String(to), state });
        at += 1;
      },
      go: (delta = 0) => steps.push(delta),
    },
    addEventListener: (_, listener) => listeners.add(listener),
  };
  const land = () => {
    const step = steps.shift();
    if (step === undefined || entries[at + step] === undefined) return;
    at += step;
    for (const listener of listeners) listener({});
  };
  return {
    host,
    path: () => url().pathname,
    land,
    pressBack: () => {
      steps.push(-1);
      while (steps.length > 0) land();
    },
  };
};
