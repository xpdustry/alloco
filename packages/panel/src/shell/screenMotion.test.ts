import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { unitWith } from "../api/TestUnits.ts";
import { createHistoryRouter } from "../browser/historyRouter.ts";
import { testHistory } from "../browser/TestHistory.ts";
import { Navigation, type Place } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { attach } from "./screenMotion.ts";

beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null, documentElement: { dataset: {} } });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const following = Effect.fn("following")(function* (first: string) {
  const navigation = yield* Navigation.make(createHistoryRouter(testHistory(first).host));
  const arriving: Array<boolean> = [];
  const view: HTMLElement = Object.assign(Object.create(null), {
    scrollTop: 0,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  });
  const { show } = attach(view, {
    ...navigation,
    setArriving: (next) => arriving.push(next),
  });
  const placeAt = (to: string): Place => {
    const { pathname: path, search } = new URL(to, "http://panel.test");
    return { path, search, entry: to, idx: 0, kind: "push", animated: false, deserted: false };
  };
  show(placeAt(first));
  return {
    go: (to: string) => navigation.navigate(to, { unguarded: true }),
    show: (to: string) => show(placeAt(to)),
    held: () => arriving.at(-1),
  };
});

const files = paths.server(unitWith().id, "files");

it.effect("holds answers until the last of two quick steps is on show", () =>
  Effect.gen(function* () {
    const screen = yield* following(files);
    expect(screen.held()).toBe(false);
    yield* screen.go(paths.recipes);
    yield* screen.go(paths.account);
    screen.show(paths.recipes);
    expect(screen.held()).toBe(true);
    screen.show(paths.account);
    expect(screen.held()).toBe(false);
  }),
);

it.effect("holds answers while another file opens, and not after coming back", () =>
  Effect.gen(function* () {
    const [first, second] = [`${files}?file=/data/a.txt`, `${files}?file=/data/b.txt`];
    const screen = yield* following(first);
    yield* screen.go(second);
    expect(screen.held()).toBe(true);
    yield* screen.go(first);
    expect(screen.held()).toBe(false);
  }),
);
