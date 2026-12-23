import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ADA, PHINNER } from "../test/fixtures.ts";
import { watchBuild } from "./build.ts";
import type { Schemas } from "./client.ts";
import {
  appendSample,
  applyEvent,
  connect,
  livenessOf,
  UPDATING_MS,
  startFailedNotice,
  type StreamHost,
  type StreamSource,
} from "./events.ts";
import { keys } from "./keys.ts";
import { ProblemError } from "./problem.ts";
import { cursorOf, readBefore, SPELL_MS } from "./sync.ts";
import { variablesQuery } from "./variables.ts";

type Me = Schemas["Me"];

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe("panel SSE cache refresh", () => {
  it.each(["organisation", "project", "domain", "port"] as const)(
    "refreshes built-in variables on %s changes",
    (kind) => {
      const client = new QueryClient();
      const key = variablesQuery({ kind: "unit", id: "unt_01" }).queryKey;
      client.setQueryData(key, { cursor: "1:1", variables: [] });
      client.setQueryData(keys.unit("unt_01"), { cursor: "1:1" });
      client.setQueryData(keys.units("prj_01"), { cursor: "1:1" });
      applyEvent(client, "resource.changed", {
        id: "1:2",
        type: "resource.changed",
        resourceId: "unt_01",
        scope: "unit:unt_01",
        at: "2026-11-23T00:00:00.000Z",
        revision: null,
        data: { kind },
      });
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(client.getQueryState(keys.unit("unt_01"))?.isInvalidated).toBe(true);
      expect(client.getQueryState(keys.units("prj_01"))?.isInvalidated).toBe(true);
      client.clear();
    },
  );

  it("reads again only the server's own views on unit.state, found from the event's path", () => {
    const client = new QueryClient();
    const path = { orgId: "org_01", projectId: "prj_01", unitId: "unt_01" };
    const own = [
      keys.unit("unt_01"),
      keys.units("prj_01"),
      keys.unitRuns("unt_01"),
      keys.orgUsage("org_01"),
    ];
    const others = [
      keys.unit("unt_02"),
      keys.units("prj_02"),
      keys.unitRuns("unt_02"),
      keys.orgUsage("org_02"),
      [...keys.operations("project:prj_01"), "all"],
      [...keys.history("unit:unt_01"), {}],
    ];
    for (const key of [...own, ...others]) client.setQueryData(key, { cursor: "1:1" });
    const changed = (with_path: boolean) =>
      applyEvent(client, "unit.state", {
        id: "1:2",
        type: "unit.state",
        resourceId: "unt_01",
        scope: "unit:unt_01",
        ...(with_path ? { path } : {}),
        at: "2026-11-23T00:00:00.000Z",
        revision: null,
        data: { state: "running", cause: null },
      });
    const stale = (keys: ReadonlyArray<ReadonlyArray<unknown>>) =>
      keys.map((key) => client.getQueryState(key)?.isInvalidated);
    changed(true);
    expect(stale(own)).toEqual([true, true, true, true]);
    expect(stale(others)).toEqual([false, false, false, false, false, false]);
    // From a node that does not name it: every server and usage view, as before paths.
    changed(false);
    expect(stale(others)).toEqual([true, true, false, true, false, false]);
    client.clear();
  });

  it("reads every domain list and server view when a domain changes, as it may route another server's port", () => {
    const client = new QueryClient();
    // Server A's domain now routes a path to server B's port: B's port is public now.
    const other = [keys.domains("unt_b"), keys.unit("unt_b"), keys.units("prj_02")];
    for (const key of other) client.setQueryData(key, { cursor: "1:1" });
    applyEvent(client, "domain.changed", {
      id: "1:2",
      type: "domain.changed",
      resourceId: "dom_01",
      scope: "unit:unt_a",
      path: { orgId: "org_01", projectId: "prj_01", unitId: "unt_a" },
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { hostname: "play.example.com", state: "active" },
    });
    expect(other.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([
      true,
      true,
      true,
    ]);
    client.clear();
  });

  it("reads every history list for a history entry, as a rename changes what older ones match", () => {
    const client = new QueryClient();
    const elsewhere = [...keys.history("project:prj_02"), { search: "paper" }];
    client.setQueryData(elsewhere, { pages: [{ cursor: "1:1" }], pageParams: [""] });
    applyEvent(client, "history.appended", {
      id: "1:2",
      type: "history.appended",
      resourceId: null,
      scope: "unit:unt_01",
      path: { orgId: "org_01", projectId: "prj_01", unitId: "unt_01" },
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { entryId: "his_01" },
    });
    expect(client.getQueryState(elsewhere)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("refreshes a server's configuration, managed keys, mounts and runs when its unit changes", () => {
    const client = new QueryClient();
    const unit = "unt_01";
    const watched = [
      keys.unit(unit),
      keys.managedFiles(unit),
      keys.keyPatches(unit),
      keys.volumes("prj_01"),
      // A run learns where its saved logs start after its row was written.
      keys.unitRuns(unit),
    ];
    for (const key of watched) client.setQueryData(key, { cursor: "1:1" });
    client.setQueryData(keys.recipes, { cursor: "1:1" });

    applyEvent(client, "resource.changed", {
      id: "1:2",
      type: "resource.changed",
      resourceId: unit,
      scope: `unit:${unit}`,
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { kind: "unit" },
    });

    const stale = (key: ReadonlyArray<unknown>) => client.getQueryState(key)?.isInvalidated;
    expect(watched.map(stale)).toEqual([true, true, true, true, true]);
    expect(stale(keys.recipes)).toBe(false);
    client.clear();
  });

  it("refreshes a server's snapshots, lists and runs, never patching them, on unit.state", () => {
    const client = new QueryClient();
    const unit = "unt_01";
    const snapshot = { cursor: "1:1", unit: { id: unit, observedState: "stopped" } };
    client.setQueryData(keys.unit(unit), snapshot);
    client.setQueryData(keys.units("prj_01"), { cursor: "1:1", units: [] });
    client.setQueryData(keys.unitRuns(unit), { cursor: "1:1", runs: [] });
    client.setQueryData(keys.recipes, { cursor: "1:1" });

    applyEvent(client, "unit.state", {
      id: "1:2",
      type: "unit.state",
      resourceId: unit,
      scope: `unit:${unit}`,
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {
        state: "running",
        cause: "manual",
      },
    });

    const stale = (key: ReadonlyArray<unknown>) => client.getQueryState(key)?.isInvalidated;
    expect([keys.unit(unit), keys.units("prj_01"), keys.unitRuns(unit)].map(stale)).toEqual([
      true,
      true,
      true,
    ]);
    expect(stale(keys.recipes)).toBe(false);
    expect(client.getQueryData(keys.unit(unit))).toBe(snapshot);
    client.clear();
  });

  it("reads once more a first unit snapshot that was out when unit.state came, cancelling none", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const unitId = "unt_01";
    const first = deferred<{ readonly cursor: string; readonly state: string }>();
    const second = deferred<{ readonly cursor: string; readonly state: string }>();
    const aborted: number[] = [];
    let calls = 0;

    const observer = new QueryObserver(client, {
      queryKey: keys.unit(unitId),
      queryFn: ({ signal }) => {
        calls += 1;
        const attempt = calls;
        signal.addEventListener("abort", () => {
          aborted.push(attempt);
        });
        return attempt === 1 ? first.promise : second.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => {});

    expect(calls).toBe(1);
    expect(observer.getCurrentResult().data).toBeUndefined();

    applyEvent(client, "unit.state", {
      id: "1:2",
      type: "unit.state",
      resourceId: unitId,
      scope: `unit:${unitId}`,
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {
        state: "running",
        cause: "manual",
      },
    });

    expect(calls, "the first read may hold the event: it is left to land").toBe(1);

    // Its answer predates the event: it shows, and is read once more.
    first.resolve({ cursor: "1:1", state: "stopped" });
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(aborted).toEqual([]);

    second.resolve({ cursor: "1:2", state: "running" });
    await second.promise;
    await Promise.resolve();
    expect(observer.getCurrentResult().data).toEqual({ cursor: "1:2", state: "running" });

    unsubscribe();
    client.clear();
  });

  it("folds a burst of unit events into one more refresh, cancelling no refetch", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = keys.units("prj_01");
    client.setQueryData(key, { cursor: "1:1", units: [] });
    const answers = [deferred<{ cursor: string }>(), deferred<{ cursor: string }>()];
    const aborted: number[] = [];
    let calls = 0;
    const observer = new QueryObserver(client, {
      queryKey: key,
      staleTime: Infinity,
      queryFn: ({ signal }) => {
        const attempt = (calls += 1);
        signal.addEventListener("abort", () => aborted.push(attempt));
        return answers[attempt - 1]?.promise ?? Promise.reject(new Error("one fetch too many"));
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    const unitState = (seq: number) =>
      applyEvent(client, "unit.state", {
        id: `1:${seq}`,
        type: "unit.state",
        resourceId: `unt_0${seq}`,
        scope: `unit:unt_0${seq}`,
        at: "2026-11-23T00:00:00.000Z",
        revision: null,
        data: { state: "running", cause: "manual" },
      });

    unitState(2);
    expect(calls, "the first event refreshes at once").toBe(1);
    for (const seq of [3, 4, 5, 6]) unitState(seq);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls, "the rest of the burst waits for the refetch in flight").toBe(1);

    answers[0]?.resolve({ cursor: "1:2" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls, "the rest of the burst, read once the first read lands").toBe(2);
    answers[1]?.resolve({ cursor: "1:6" });
    await vi.advanceTimersByTimeAsync(SPELL_MS);
    expect(observer.getCurrentResult().data).toEqual({ cursor: "1:6" });
    expect(aborted).toEqual([]);

    unsubscribe();
    client.clear();
    vi.useRealTimers();
  });

  describe("around Load more", () => {
    const unit = "unt_01";
    const unitState = (client: QueryClient, seq: number) =>
      applyEvent(client, "unit.state", {
        id: `1:${seq}`,
        type: "unit.state",
        resourceId: unit,
        scope: `unit:${unit}`,
        at: "2026-11-23T00:00:00.000Z",
        revision: null,
        data: { state: "running", cause: "manual" },
      });
    /** A paged list whose every read waits for the test to answer it, by page. */
    const pagedRuns = async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const waiting: Array<{ page: number; answer: (version: string) => void }> = [];
      const aborted: number[] = [];
      const observer = new InfiniteQueryObserver(client, {
        queryKey: keys.unitRuns(unit),
        initialPageParam: 1,
        getNextPageParam: (last: { page: number; version: string }) =>
          last.page < 3 ? last.page + 1 : undefined,
        queryFn: ({ pageParam, signal }) =>
          new Promise<{ page: number; version: string }>((resolve) => {
            signal.addEventListener("abort", () => aborted.push(pageParam));
            waiting.push({
              page: pageParam,
              answer: (version) => resolve({ page: pageParam, version }),
            });
          }),
      });
      const unsubscribe = observer.subscribe(() => {});
      const answer = async (version: string) => {
        for (const read of waiting.splice(0)) read.answer(version);
        await vi.advanceTimersByTimeAsync(0);
      };
      await answer("old");
      const pages = () =>
        observer.getCurrentResult().data?.pages.map(({ page, version }) => `${page}:${version}`);
      return { client, observer, unsubscribe, answer, pages, aborted, waiting };
    };

    afterEach(() => vi.useRealTimers());

    it("keeps the page asked for, then reads every page anew, for a burst during it", async () => {
      vi.useFakeTimers();
      const { client, observer, unsubscribe, answer, pages, aborted } = await pagedRuns();
      void observer.fetchNextPage();
      unitState(client, 2);
      unitState(client, 3);
      await vi.advanceTimersByTimeAsync(100);
      await answer("old");
      await answer("new");
      await answer("new");
      expect(pages()).toEqual(["1:new", "2:new"]);
      expect(aborted).toEqual([]);
      unsubscribe();
      client.clear();
    });

    it("reads the first page anew when Load more cuts short the refetch an event started", async () => {
      vi.useFakeTimers();
      const { client, observer, unsubscribe, answer, pages } = await pagedRuns();
      unitState(client, 2);
      void observer.fetchNextPage();
      await answer("new");
      await vi.advanceTimersByTimeAsync(SPELL_MS);
      await answer("new");
      await answer("new");
      expect(pages()).toEqual(["1:new", "2:new"]);
      unsubscribe();
      client.clear();
    });

    it("stops waiting on a read whose query is gone, as on sign-out", async () => {
      vi.useFakeTimers();
      const { client, observer, unsubscribe } = await pagedRuns();
      void observer.fetchNextPage();
      unitState(client, 2);
      client.clear();
      unsubscribe();
      await vi.advanceTimersByTimeAsync(100);
      expect(client.getQueryCache().hasListeners()).toBe(false);
    });
  });

  it("reads once more a first capability check that was out when rights.changed came", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = deferred<{ readonly status: string }>();
    const second = deferred<{ readonly status: string }>();
    let calls = 0;

    const observer = new QueryObserver(client, {
      queryKey: [...keys.checks, "files.write", { unit: "unt_01" }],
      queryFn: () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => {});

    expect(calls).toBe(1);

    applyEvent(client, "rights.changed", {
      id: "1:5",
      type: "rights.changed",
      resourceId: null,
      scope: "node",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {},
    });

    expect(calls).toBe(1);

    // A check carries no cursor: having left before the change, it may predate it.
    first.resolve({ status: "deny" });
    await vi.waitFor(() => expect(calls).toBe(2));

    second.resolve({ status: "allow" });
    await second.promise;
    await Promise.resolve();
    expect(observer.getCurrentResult().data).toEqual({ status: "allow" });

    unsubscribe();
    client.clear();
  });

  const rightsMoved = (client: QueryClient) =>
    applyEvent(client, "capabilities.invalidated", {
      id: "1:5",
      type: "capabilities.invalidated",
      resourceId: null,
      scope: "node",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {},
    });

  /** Mounted reads of who the session is, answered by `answer`, and of the recipes. */
  const mounted = (initial: Me | undefined, answer: () => Promise<Me>) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const reads: Array<string> = [];
    const stops = [
      new QueryObserver<Me>(client, {
        queryKey: keys.me,
        ...(initial === undefined ? {} : { initialData: initial }),
        staleTime: Infinity,
        queryFn: () => {
          reads.push("me");
          return answer();
        },
      }).subscribe(() => {}),
      new QueryObserver<string>(client, {
        queryKey: keys.recipes,
        initialData: "before",
        staleTime: Infinity,
        queryFn: () => {
          reads.push("recipes");
          return Promise.resolve("after");
        },
      }).subscribe(() => {}),
    ];
    const end = () => {
      for (const stop of stops) stop();
      client.clear();
    };
    return { client, reads, end };
  };

  it("learns who the session sees the node as before reading the rest again", async () => {
    const settled = deferred<Me>();
    const { client, reads, end } = mounted(PHINNER, () => settled.promise);
    rightsMoved(client);
    await Promise.resolve();
    expect(reads).toEqual(["me"]);
    settled.resolve(PHINNER);
    await vi.waitFor(() => expect(reads).toEqual(["me", "recipes"]));
    end();
  });

  it("reads nothing again for a person the tab no longer shows", async () => {
    const { client, reads, end } = mounted(PHINNER, () => Promise.resolve(ADA));
    rightsMoved(client);
    await vi.waitFor(() => expect(client.getQueryData(keys.me)).toEqual(ADA));
    // The next change, under the same eyes, is the first to read the recipes.
    rightsMoved(client);
    await vi.waitFor(() => expect(reads).toContain("recipes"));
    expect(reads).toEqual(["me", "me", "recipes"]);
    end();
  });

  it("asks anew when the first read of who the session is may predate the change", async () => {
    const first = deferred<Me>();
    const answers = [first.promise, Promise.resolve({ ...ADA, cursor: "1:6" })];
    const { client, reads, end } = mounted(undefined, () => answers.shift() ?? first.promise);
    rightsMoved(client);
    first.resolve({ ...PHINNER, cursor: "1:4" });
    await vi.waitFor(() => expect(client.getQueryData(keys.me)).toEqual({ ...ADA, cursor: "1:6" }));
    expect(reads.filter((read) => read === "me")).toHaveLength(2);
    end();
  });

  it("refetches after a reset from the same build, and reloads once the node runs another", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let calls = 0;
    const observer = new QueryObserver(client, {
      queryKey: keys.people,
      queryFn: () => {
        calls += 1;
        return Promise.resolve({ cursor: `1:${calls}`, people: [] });
      },
    });
    const unsubscribe = observer.subscribe(() => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    const reloads: Array<string> = [];
    const build = watchBuild(() => reloads.push("reload"));
    // The first health answer names the build the page was loaded from.
    expect(build("sha256:old")).toBe(false);

    applyEvent(
      client,
      "reset",
      { type: "reset", data: { reason: "boot_epoch_mismatch", buildId: "sha256:old" } },
      build,
    );
    expect(calls).toBe(2);
    expect(reloads).toEqual([]);

    applyEvent(
      client,
      "reset",
      { type: "reset", data: { reason: "boot_epoch_mismatch", buildId: "sha256:new" } },
      build,
    );
    expect(reloads).toEqual(["reload"]);
    expect(calls).toBe(2);

    unsubscribe();
    client.clear();
  });

  it("invalidates people and system queries when a node-scoped history event arrives", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(keys.people, { cursor: "1:1", people: [] });
    client.setQueryData(keys.systemBackups, { backups: [] });

    applyEvent(client, "history.appended", {
      id: "1:6",
      type: "history.appended",
      resourceId: null,
      scope: "org:org_1",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { entryId: "his_1" },
    });
    expect(client.getQueryState(keys.people)?.isInvalidated).toBe(false);
    expect(client.getQueryState(keys.systemBackups)?.isInvalidated).toBe(false);

    applyEvent(client, "history.appended", {
      id: "1:7",
      type: "history.appended",
      resourceId: null,
      scope: "node",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { entryId: "his_2" },
    });
    expect(client.getQueryState(keys.people)?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.systemBackups)?.isInvalidated).toBe(true);

    client.clear();
  });

  it("refreshes the organisation settings families on the events that change them", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const seed = () => {
      client.setQueryData(keys.org("org_1"), { cursor: "1:1" });
      client.setQueryData(keys.memberships("org:org_1"), {
        cursor: "1:1",
        memberships: [],
        roles: [],
        places: [],
      });
      client.setQueryData(keys.roles("org_1"), { cursor: "1:1", roles: [] });
      client.setQueryData(keys.shares("org_1"), { cursor: "1:1", outgoing: [], incoming: [] });
      client.setQueryData(keys.invites("org_1"), { cursor: "1:1", invites: [] });
      client.setQueryData(keys.integrations("org_1"), { cursor: "1:1", integrations: [] });
      client.setQueryData(keys.recipes, { cursor: "1:1", recipes: [] });
      client.setQueryData(keys.recipe("rcp_1"), { cursor: "1:1" });
    };
    const invalidated = (key: ReadonlyArray<unknown>) => client.getQueryState(key)?.isInvalidated;
    const base = { at: "2026-11-23T00:00:00.000Z", revision: null } as const;

    seed();
    applyEvent(client, "resource.changed", {
      ...base,
      id: "1:2",
      type: "resource.changed",
      scope: "org:org_1",
      resourceId: "org_1",
      data: { kind: "organisation" },
    });
    expect(invalidated(keys.org("org_1"))).toBe(true);
    expect(invalidated(keys.recipe("rcp_1"))).toBe(false);

    applyEvent(client, "resource.changed", {
      ...base,
      id: "1:3",
      type: "resource.changed",
      scope: "node",
      resourceId: "rcp_1",
      data: { kind: "recipe" },
    });
    expect(invalidated(keys.recipes)).toBe(true);
    expect(invalidated(keys.recipe("rcp_1"))).toBe(true);

    applyEvent(client, "resource.changed", {
      ...base,
      id: "1:4",
      type: "resource.changed",
      scope: "org:org_1",
      resourceId: "int_1",
      data: { kind: "integration" },
    });
    expect(invalidated(keys.integrations("org_1"))).toBe(true);
    expect(invalidated(keys.memberships("org:org_1"))).toBe(false);

    applyEvent(client, "rights.changed", {
      ...base,
      id: "1:5",
      type: "rights.changed",
      scope: "org:org_1",
      resourceId: null,
      data: {},
    });
    for (const key of [
      keys.memberships("org:org_1"),
      keys.roles("org_1"),
      keys.shares("org_1"),
      keys.invites("org_1"),
    ]) {
      expect(invalidated(key)).toBe(true);
    }

    client.clear();
  });

  it("tells a failed start to the person who asked for it only, and refreshes the server", () => {
    const client = new QueryClient();
    const unit = "unt_01";
    client.setQueryData(keys.me, { person: { id: "per_01", username: "ada" } });
    client.setQueryData(keys.unit(unit), { cursor: "1:1", unit: { id: unit, name: "paper" } });
    const failed = (actor: string) =>
      ({
        id: "1:2",
        type: "unit.start.failed",
        resourceId: unit,
        scope: `unit:${unit}`,
        at: "2026-12-03T00:00:00.000Z",
        revision: null,
        data: { reason: "Port 25565 is taken.", actor },
      }) as const;

    expect(startFailedNotice(client, failed("person:per_02"))).toBeUndefined();
    expect(startFailedNotice(client, failed("system"))).toBeUndefined();
    expect(startFailedNotice(client, failed("person:per_01"))).toEqual({
      title: "Failed to start paper",
      detail: "Port 25565 is taken.",
    });

    client.removeQueries({ queryKey: keys.unit(unit) });
    client.setQueryData(keys.units("prj_01"), { cursor: "1:1", units: [{ id: unit, name: "mc" }] });
    expect(startFailedNotice(client, failed("person:per_01"))?.title).toBe("Failed to start mc");
    client.removeQueries({ queryKey: keys.units("prj_01") });
    expect(startFailedNotice(client, failed("person:per_01"))?.title).toBe(
      "Failed to start the server",
    );

    client.setQueryData(keys.unit(unit), { cursor: "1:1", unit: { id: unit, name: "paper" } });
    applyEvent(client, "unit.start.failed", failed("system"));
    expect(client.getQueryState(keys.unit(unit))?.isInvalidated).toBe(true);
    client.clear();
  });

  it("drops a deleted resource's unwatched detail and refreshes only its family", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(keys.recipes, { cursor: "1:1", recipes: [] });
    client.setQueryData(keys.recipe("rcp_1"), { cursor: "1:1" });
    client.setQueryData(keys.units("prj_01"), { cursor: "1:1", units: [] });
    client.setQueryData(keys.metrics("unt_01"), { metrics: { samples: [] } });

    applyEvent(client, "resource.deleted", {
      id: "1:2",
      type: "resource.deleted",
      scope: "node",
      resourceId: "rcp_1",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {},
    });
    expect(client.getQueryState(keys.recipe("rcp_1"))).toBeUndefined();
    expect(client.getQueryState(keys.recipes)?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.units("prj_01"))?.isInvalidated).toBe(false);
    expect(client.getQueryState(keys.metrics("unt_01"))?.isInvalidated).toBe(false);

    // A deleted volume no longer counts toward its organisation's usage.
    client.setQueryData(keys.orgUsage("org_01"), { cursor: "1:1" });
    applyEvent(client, "resource.deleted", {
      id: "1:3",
      type: "resource.deleted",
      scope: "node",
      resourceId: "vol_1",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: {},
    });
    expect(client.getQueryState(keys.orgUsage("org_01"))?.isInvalidated).toBe(true);

    client.clear();
  });
});

/** A stand-in `EventSource`: records its URL and lets the test fail it. */
class FakeSource implements StreamSource {
  readyState = 0;
  readonly url: URL;
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  constructor(url: URL) {
    this.url = url;
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data = "", lastEventId = "") {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data, lastEventId }));
    }
  }
}

const fakeHost = () => {
  const page = new EventTarget();
  const sources: Array<FakeSource> = [];
  const clock = { now: 0, visible: true };
  const host: StreamHost = {
    origin: "http://127.0.0.1:4180",
    page,
    open: (url) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    now: () => clock.now,
    visible: () => clock.visible,
  };
  return { page, sources, host, clock };
};

const pageShow = (persisted: boolean) => Object.assign(new Event("pageshow"), { persisted });

describe("panel SSE page lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks again who the session sees the node as once a dropped stream is back", () => {
    const client = new QueryClient();
    const { host, sources } = fakeHost();
    client.setQueryData(keys.me, "someone");
    const stale = () => client.getQueryState(keys.me)?.isInvalidated;
    const stop = connect(client, "me", undefined, host);
    sources[0]?.emit("open");
    expect(stale()).toBe(false);
    // The browser reconnects by itself: the source never reads as closed.
    sources[0]?.emit("error");
    sources[0]?.emit("open");
    expect(stale()).toBe(true);
    stop();
    client.clear();
  });

  it("closes the stream on pagehide and reopens it after its cursor on a bfcache restore", () => {
    const client = new QueryClient();
    const { page, sources, host } = fakeHost();
    const stop = connect(client, "me", "1:1", host);
    expect(sources).toHaveLength(1);
    sources[0]?.emit("history.appended", "{}", "1:4");

    page.dispatchEvent(new Event("pagehide"));
    expect(sources[0]?.readyState).toBe(2);

    page.dispatchEvent(pageShow(false));
    expect(sources).toHaveLength(1);

    page.dispatchEvent(pageShow(true));
    expect(sources).toHaveLength(2);
    expect(sources[1]?.url.searchParams.get("after")).toBe("1:4");

    page.dispatchEvent(pageShow(true));
    expect(sources).toHaveLength(2);

    stop();
    client.clear();
  });

  it("retries every second while the node it lost said it was updating", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const { sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    sources[0]?.emit("open");
    sources[0]?.emit("node.updating", '{"type":"node.updating","data":{"kind":"update"}}');
    // Unannounced, the third retry would wait 5 seconds: the gateway answers 502 meanwhile.
    for (let attempt = 1; attempt <= 4; attempt++) {
      const last = sources.at(-1);
      last?.close();
      last?.emit("error");
      vi.advanceTimersByTime(1000);
      expect(sources).toHaveLength(attempt + 1);
    }
    // Back: the announcement is spent, and the next cut backs off as an outage does.
    sources.at(-1)?.emit("open");
    sources.at(-1)?.close();
    sources.at(-1)?.emit("error");
    vi.advanceTimersByTime(1000);
    const after = sources.length;
    sources.at(-1)?.close();
    sources.at(-1)?.emit("error");
    vi.advanceTimersByTime(1000);
    expect(sources).toHaveLength(after);
    stop();
    client.clear();
  });

  it("cancels a pending reconnect on pagehide", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const { page, sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    const first = sources[0];
    first?.close();
    first?.emit("error");

    page.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(1);

    stop();
    client.clear();
  });

  it("stops listening to the page once unmounted", () => {
    const client = new QueryClient();
    const { page, sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    stop();
    expect(sources[0]?.readyState).toBe(2);

    page.dispatchEvent(pageShow(true));
    expect(sources).toHaveLength(1);

    client.clear();
  });

  it("reads failed queries again while the stream stays open, but not refusals", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const answers = [new ProblemError(undefined, 0), "back"];
    const units = vi.fn(async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const missing = vi.fn(async () => {
      throw new ProblemError(undefined, 404);
    });
    const watched = [
      new QueryObserver(client, { queryKey: ["units"], queryFn: units }),
      new QueryObserver(client, { queryKey: ["gone"], queryFn: missing }),
    ].map((observer) => observer.subscribe(() => undefined));
    await vi.waitFor(() => expect(client.getQueryState(["gone"])?.status).toBe("error"));
    expect(client.getQueryState(["units"])?.status).toBe("error");

    const { sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    sources[0]?.emit("open");
    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.getQueryData(["units"])).toBe("back");
    expect(units).toHaveBeenCalledTimes(2);
    expect(missing).toHaveBeenCalledTimes(1);
    stop();
    for (const unsubscribe of watched) unsubscribe();
    client.clear();
  });

  it("reopens after its cursor once the browser is back online", () => {
    const client = new QueryClient();
    const { page, sources, host } = fakeHost();
    const stop = connect(client, "me", "1:1", host);
    sources[0]?.emit("history.appended", "{}", "1:7");
    page.dispatchEvent(new Event("online"));
    expect(sources[0]?.readyState).toBe(2);
    expect(sources[1]?.url.searchParams.get("after")).toBe("1:7");
    stop();
    client.clear();
  });

  it("reopens a stream that may have died while the machine slept, and only then", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const { sources, host, clock } = fakeHost();
    const stop = connect(client, "me", "1:1", host);
    clock.now += 15_000;
    vi.advanceTimersByTime(15_000);
    expect(sources).toHaveLength(1);
    // Asleep for hours: timers stood still while the clock ran on.
    clock.now += 4 * 3_600_000;
    vi.advanceTimersByTime(15_000);
    expect(sources).toHaveLength(2);
    expect(sources[1]?.url.searchParams.get("after")).toBe("1:1");
    stop();
    client.clear();
  });

  it("reopens a tab shown again after a long while away, not after a glance elsewhere", () => {
    const client = new QueryClient();
    const { page, sources, host, clock } = fakeHost();
    const stop = connect(client, "me", "1:1", host);
    const showAfter = (away: number) => {
      clock.visible = false;
      page.dispatchEvent(new Event("visibilitychange"));
      clock.now += away;
      clock.visible = true;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    showAfter(5_000);
    expect(sources).toHaveLength(1);
    showAfter(30 * 60_000);
    expect(sources).toHaveLength(2);
    stop();
    client.clear();
  });

  it("leaves a stream closed by pagehide to pageshow", () => {
    const client = new QueryClient();
    const { page, sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    page.dispatchEvent(new Event("pagehide"));
    page.dispatchEvent(new Event("online"));
    expect(sources).toHaveLength(1);
    stop();
    client.clear();
  });
});

describe("snapshots and the stream they are kept fresh by", () => {
  const stale = (client: QueryClient, key: ReadonlyArray<unknown>) =>
    client.getQueryState(key)?.isInvalidated;

  it("reads again a snapshot read before the cursor its stream opened at, cached or landing later", async () => {
    const client = new QueryClient();
    const { host } = fakeHost();
    // A read that is still out when the stream opens may land older.
    const reads = vi
      .fn<() => Promise<{ cursor: string }>>()
      .mockResolvedValueOnce({ cursor: "b1:116" })
      .mockResolvedValue({ cursor: "b1:121" });
    const observer = new QueryObserver(client, {
      queryKey: keys.unit("unt_late"),
      queryFn: reads,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    // The server's own read was held while it started: its snapshot is older than the org's.
    client.setQueryData(keys.unit("unt_paper"), { cursor: "b1:114", unit: {} });
    client.setQueryData(keys.unit("unt_map"), { cursor: "b1:117", unit: {} });
    client.setQueryData(keys.units("prj_01"), { cursor: "b0:900", units: [] });
    const stop = connect(client, "org:org_1", "b1:117", host);
    expect(stale(client, keys.unit("unt_paper"))).toBe(true);
    expect(stale(client, keys.unit("unt_map"))).toBe(false);
    // Read in a boot before the stream's: whatever happened since is unknown.
    expect(stale(client, keys.units("prj_01"))).toBe(true);

    // The read that was still out lands older: it is read again too.
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual({ cursor: "b1:121" }));
    expect(reads).toHaveBeenCalledTimes(2);
    unsubscribe();
    stop();
    client.clear();
  });

  it("reads again what holds no cursor but was read before the stream opened", () => {
    const client = new QueryClient();
    const { host } = fakeHost();
    // Nothing says when these were read: an event before the stream's cursor may be missing.
    client.setQueryData(keys.files("unt_01", "/"), { entries: [] });
    client.setQueryData([...keys.checks, "files.write", { unit: "unt_01" }], {
      status: "allow",
      cursor: "b1:117",
    });
    // Nothing read yet, as a refused read: the panel's own retry cadence reads it again.
    client.getQueryCache().build(client, { queryKey: keys.me });
    const stop = connect(client, "me", "b1:117", host);
    expect(stale(client, keys.files("unt_01", "/"))).toBe(true);
    // A decision is read at a cursor like any snapshot.
    expect(stale(client, [...keys.checks, "files.write", { unit: "unt_01" }])).toBe(false);
    expect(stale(client, keys.me)).toBe(false);
    stop();
    client.clear();
  });

  it("tells a cursor read before another, within one boot", () => {
    expect(cursorOf({ cursor: "b1:3", units: [] })).toBe("b1:3");
    expect(cursorOf({ pages: [{ cursor: "b1:4" }], pageParams: [] })).toBe("b1:4");
    // Load more appends a page to older ones: the list is as old as its oldest page.
    expect(cursorOf({ pages: [{ cursor: "b1:7" }, { cursor: "b1:5" }], pageParams: [] })).toBe(
      "b1:5",
    );
    expect(cursorOf({ pages: [{ cursor: "b1:7" }, {}], pageParams: [] })).toBeUndefined();
    expect(cursorOf({ units: [] })).toBeUndefined();
    expect(readBefore("b1:9", "b1:10", false)).toBe(true);
    expect(readBefore("b1:10", "b1:10", false)).toBe(false);
    expect(readBefore("b1:100", "b1:20", false)).toBe(false);
    expect(readBefore("b0:100", "b1:20", false)).toBe(false);
    expect(readBefore("b0:100", "b1:20", true)).toBe(true);
  });
});

describe("a server's setup follows its operation", () => {
  it("reads every view of a server again when an operation changes, as Abandon does", () => {
    const client = new QueryClient();
    client.setQueryData(keys.unit("unt_1"), { cursor: "b1:1", unit: {} });
    client.setQueryData(keys.units("prj_01"), { cursor: "b1:1", units: [] });
    applyEvent(client, "operation.changed", {
      id: "b1:2",
      type: "operation.changed",
      resourceId: "op_1",
      scope: "unit:unt_1",
      at: "2026-11-23T00:00:00.000Z",
      revision: null,
      data: { state: "cancelled", currentStep: null, steps: [] },
    });
    expect(client.getQueryState(keys.unit("unt_1"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.units("prj_01"))?.isInvalidated).toBe(true);
    client.clear();
  });

  it("refreshes a server's files once one of its operations ends, not while it runs", () => {
    const client = new QueryClient();
    const listing = keys.files("unt_1", "/data");
    const other = keys.files("unt_2", "/data");
    const changed = (state: "running" | "done") =>
      applyEvent(client, "operation.changed", {
        id: "b1:2",
        type: "operation.changed",
        resourceId: "op_1",
        scope: "unit:unt_1",
        at: "2026-11-23T00:00:00.000Z",
        revision: null,
        data: { state, currentStep: null, steps: [] },
      });
    const stale = (key: ReadonlyArray<unknown>) => client.getQueryState(key)?.isInvalidated;
    for (const key of [listing, other]) client.setQueryData(key, { entries: [] });
    changed("running");
    expect([stale(listing), stale(other)]).toEqual([false, false]);
    changed("done");
    expect([stale(listing), stale(other)]).toEqual([true, false]);
    client.clear();
  });
});

describe("whether the page is live", () => {
  const LIVE = { state: "live", since: null } as const;

  it("is not live while a stream the page needs waits on a read that failed", () => {
    // R3-02: the organisation's read failed after an outage, so its stream never opened.
    expect(livenessOf(["open", "down"], true, LIVE, 1000)).toEqual({
      state: "reconnecting",
      since: 1000,
    });
    expect(livenessOf(["open", "connecting"], true, LIVE, 1000)).toEqual({
      state: "connecting",
      since: 1000,
    });
  });

  it("keeps saying since when it last was live, until it is again", () => {
    const down = livenessOf(["down"], true, LIVE, 1000);
    expect(livenessOf(["down", "connecting"], true, down, 9000).since).toBe(1000);
    expect(livenessOf(["open", "open"], true, down, 9000)).toEqual(LIVE);
  });

  it("reads offline as not live, whatever the streams think", () => {
    expect(livenessOf(["open"], false, LIVE, 5000)).toEqual({ state: "offline", since: 5000 });
  });

  it("says updating, not reconnecting, while a cut follows the node's announcement", () => {
    const down = livenessOf(["down"], true, LIVE, 1000, 500);
    expect(down).toEqual({ state: "updating", since: 1000 });
    expect(livenessOf(["open"], true, down, 9000, 500)).toEqual(LIVE);
    // Offline is the browser's own word, and an update past its budget is an outage.
    expect(livenessOf(["down"], false, LIVE, 1000, 500).state).toBe("offline");
    expect(livenessOf(["down"], true, LIVE, 500 + UPDATING_MS, 500).state).toBe("reconnecting");
  });

  it("is connecting, never live, before any stream it needs exists", () => {
    expect(livenessOf([], true, { state: "connecting", since: null }, 0)).toEqual({
      state: "connecting",
      since: null,
    });
  });
});

describe("a stream that drops", () => {
  it("drops a frame that is not JSON and keeps listening", () => {
    const client = new QueryClient();
    const { sources, host } = fakeHost();
    const stop = connect(client, "me", "1:1", host);
    expect(() => sources[0]?.emit("history.appended", "{not json", "1:2")).not.toThrow();
    expect(sources).toHaveLength(1);
    stop();
    client.clear();
  });

  it("reads again what failed on screen once it opens again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answers = 0;
    const observer = new QueryObserver(client, {
      queryKey: keys.org("org_1"),
      queryFn: () => {
        answers += 1;
        return answers === 1 ? Promise.reject(new Error("503")) : Promise.resolve({ ok: true });
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(client.getQueryState(keys.org("org_1"))?.status).toBe("error"));
    const { sources, host } = fakeHost();
    const stop = connect(client, "me", undefined, host);
    sources[0]?.emit("open");
    expect(answers).toBe(1);
    sources[0]?.emit("error");
    sources[0]?.emit("open");
    await vi.waitFor(() => expect(client.getQueryData(keys.org("org_1"))).toEqual({ ok: true }));
    stop();
    unsubscribe();
    client.clear();
  });
});

describe("a server's recent samples", () => {
  const sample = (runId: string, second: number) => ({
    runId,
    sampledAt: new Date(Date.UTC(2026, 11, 10, 12, 0, second)).toISOString(),
    intervalMs: 2000,
    cpuCores: second,
    memoryBytes: 0,
    rxBytesTotal: 0,
    txBytesTotal: 0,
    readBytesTotal: 0,
    writtenBytesTotal: 0,
  });

  it("keeps the last 24 samples of the current run", () => {
    let history = appendSample([], sample("run_a", 0));
    for (let second = 1; second < 30; second += 1) {
      history = appendSample(history, sample("run_a", second));
    }
    expect(history.map((each) => each.cpuCores)).toEqual(
      Array.from({ length: 24 }, (_, index) => index + 6),
    );
  });

  it("starts over on a new run and drops replayed samples", () => {
    const first = appendSample(appendSample([], sample("run_a", 0)), sample("run_a", 2));
    expect(appendSample(first, sample("run_a", 2))).toBe(first);
    expect(appendSample(first, sample("run_b", 4))).toEqual([sample("run_b", 4)]);
  });
});
