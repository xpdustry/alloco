import { Gateway, Ids } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { at, orgId } from "../account/shared/TestAccount.ts";
import { approvedDomainProblem } from "./approvedDomainEntry.ts";
import { type Holder, isOver, shortfallOf, suggestedStops } from "./budgetStops.ts";
import {
  blankIntegration,
  integrationDraftOf,
  integrationUpdateOf,
  isIntegrationReady,
} from "./integrationDraft.ts";
import {
  addDraft,
  draftChanged,
  freeBlock,
  laneOf,
  laneProblem,
  laneRoom,
  sizeLimits,
  spanOf,
  splitLane,
  strandedBy,
} from "./portLayout.ts";

const holder = (id: string, cpuMillis: number, memoryMiB: number): Holder => ({
  id: Ids.UnitId.make(id),
  name: id,
  project: "Games",
  cpuMillis,
  memoryMiB,
});

describe("lowering a budget", () => {
  const held = { cpuMillis: 7000, memoryMiB: 7168 };
  const large = holder("unt_3rjwbb", 4000, 4096);
  const middle = holder("unt_4rjwbb", 2000, 2048);
  const small = holder("unt_5rjwbb", 1000, 1024);
  const holders = [large, middle, small];

  it("stops the fewest servers, and among those the ones that free the least", () => {
    const stops = (cpuMillis: number, memoryMiB: number | null = null) =>
      suggestedStops(held, { cpuMillis, memoryMiB }, holders);
    expect(stops(7000)).toEqual([]);
    expect(stops(5500)).toEqual([middle.id]);
    expect(stops(2000)).toEqual([large.id, small.id]);
    expect(stops(7000, 6144)).toEqual([small.id]);
  });

  it("is still over when every server together does not free enough", () => {
    const budget = { cpuMillis: 0, memoryMiB: null };
    expect(suggestedStops({ ...held, cpuMillis: 9000 }, budget, holders)).toHaveLength(3);
    expect(isOver(shortfallOf({ ...held, cpuMillis: 9000 }, budget, holders))).toBe(true);
    expect(isOver(shortfallOf(held, budget, holders))).toBe(false);
  });
});

describe("port ranges", () => {
  const range = { fromPort: 25_000, toPort: 25_099 };

  const other = { name: "Other", span: { fromPort: 25_050, toPort: 25_149 } };

  it("reads a range as its start and how many ports it holds", () => {
    expect(laneOf(range, 0)).toEqual({ key: 0, start: "25000", size: "100" });
    expect(spanOf({ key: 0, start: "65530", size: "6" })).toEqual({
      fromPort: 65_530,
      toPort: 65_535,
    });
    expect(spanOf({ key: 0, start: "65530", size: "7" })).toBeNull();
    expect(spanOf({ key: 0, start: "25000", size: "0" })).toBeNull();
    expect(splitLane(laneOf({ fromPort: 50_000, toPort: 50_030 }, 0), 1)).toEqual([
      { key: 0, start: "50000", size: "16" },
      { key: 1, start: "50016", size: "15" },
    ]);
  });

  it("offers to shrink or move a range that overlaps another organisation's", () => {
    const problem = laneProblem([laneOf(range, 0)], 0, [other], []);
    expect(problem?.message).toBe("Overlaps Other's range 25050–25149.");
    expect(problem?.fixes).toEqual([
      { label: "Shrink to 50 ports", span: { fromPort: 25_000, toPort: 25_049 } },
      { label: "Move to 25150–25249", span: { fromPort: 25_150, toPort: 25_249 } },
    ]);
    expect(freeBlock([{ fromPort: 1024, toPort: 65_535 }], 10)).toBeNull();
  });

  it("offers to shrink a range that runs past the highest port", () => {
    const problem = laneProblem([{ key: 0, start: "65500", size: "100" }], 0, [], []);
    expect(problem?.message).toBe("That ends at 65599, past 65535.");
    expect(problem?.fixes).toEqual([
      { label: "Shrink to 36 ports", span: { fromPort: 65_500, toPort: 65_535 } },
    ]);
    const near = { name: "Other", span: { fromPort: 65_520, toPort: 65_535 } };
    expect(laneProblem([{ key: 0, start: "65500", size: "100" }], 0, [near], [])?.fixes).toEqual([
      { label: "Shrink to 20 ports", span: { fromPort: 65_500, toPort: 65_519 } },
    ]);
  });

  it("offers only fixes that keep the ports in use inside the range", () => {
    expect(laneProblem([laneOf(range, 0)], 0, [other], [25_010])?.fixes).toEqual([
      { label: "Shrink to 50 ports", span: { fromPort: 25_000, toPort: 25_049 } },
    ]);
    expect(
      laneProblem([laneOf({ fromPort: 25_040, toPort: 25_059 }, 0)], 0, [other], [25_045])?.fixes,
    ).toEqual([{ label: "Shrink to 10 ports", span: { fromPort: 25_040, toPort: 25_049 } }]);
    expect(
      laneProblem([laneOf({ fromPort: 25_040, toPort: 25_059 }, 0)], 0, [other], [25_041, 25_052])
        ?.fixes,
    ).toEqual([]);
  });

  it("opens Add ports on the next block that fits, quiet until the start is typed", () => {
    const own = [{ fromPort: 50_000, toPort: 50_030 }];
    const taken = [{ name: "Other", span: { fromPort: 50_040, toPort: 50_099 } }];
    expect(addDraft(null, "1", own, taken)).toMatchObject({
      start: "50031",
      span: { fromPort: 50_031, toPort: 50_031 },
      problem: null,
    });
    expect(addDraft(null, "20", own, taken).next).toEqual({ fromPort: 50_100, toPort: 50_119 });
    expect(addDraft(null, "20", own, taken).start).toBe("50100");
    expect(addDraft("", "1", own, taken).problem).toBe("Enter a start port.");
    expect(addDraft(null, "99999", own, taken)).toMatchObject({
      start: "50031",
      problem: "That ends at 150029, past 65535.",
    });
    expect(addDraft("50035", "10", own, taken).problem).toBe("Overlaps Other's range 50040–50099.");
  });

  it("names the ports in use that a smaller range leaves out", () => {
    const smaller = laneOf({ fromPort: 25_000, toPort: 25_009 }, 0);
    expect(strandedBy([smaller], [range], [25_005, 25_050])).toEqual([
      { key: 0, ports: [25_050], was: range },
    ]);
    expect(draftChanged([smaller], [range])).toBe(true);
    expect(draftChanged([laneOf(range, 0)], [range])).toBe(false);
  });

  it("bounds a range's size by the next range and the ports in use, and says why", () => {
    const lanes = [laneOf({ fromPort: 24_990, toPort: 24_999 }, 0), laneOf(range, 1)];
    expect(sizeLimits(24_990, laneRoom(lanes, 0, []), [24_995])).toEqual({
      min: 6,
      max: 10,
      grow: "Up to 10 ports fit from 24990: port 25000 is in your range 25000–25099.",
      shrink: "Port 24995 is in use, so this range keeps at least 6 ports.",
    });
    expect(
      sizeLimits(25_040, laneRoom([{ key: 0, start: "25040", size: "1" }], 0, [other]), []),
    ).toEqual({
      min: 1,
      max: 10,
      grow: "Up to 10 ports fit from 25040: port 25050 belongs to Other's range.",
      shrink: "A range has at least 1 port.",
    });
    expect(
      sizeLimits(65_530, laneRoom([{ key: 0, start: "65530", size: "1" }], 0, []), []).grow,
    ).toBe("Up to 6 ports fit from 65530: 65535 is the highest port.");
    expect(
      sizeLimits(65_535, laneRoom([{ key: 0, start: "65535", size: "1" }], 0, []), []).grow,
    ).toBe("Only 1 port fits from 65535: 65535 is the highest port.");
  });
});

describe("integrations", () => {
  const store = Gateway.Integration.make({
    id: Ids.IntegrationId.make("int_3rjwbb"),
    organisationId: orgId,
    kind: "s3",
    name: "Backups",
    address: "https://s3.example.com/bucket",
    accessKeyId: "AKIA",
    username: null,
    discord: null,
    hasCredential: true,
    revision: 4,
    createdAt: at("01"),
    updatedAt: at("01"),
  });

  it("sends only what changed, and the secret only when a new one is typed", () => {
    const draft = integrationDraftOf(store);
    expect(integrationUpdateOf(store, draft)).toEqual({ revision: 4 });
    expect(integrationUpdateOf(store, { ...draft, name: " Archive ", secret: "new" })).toEqual({
      revision: 4,
      name: "Archive",
      credential: "new",
    });
  });

  it("needs a secret only for a new integration", () => {
    const draft = integrationDraftOf(store);
    expect(isIntegrationReady(draft, "edit")).toBe(true);
    expect(isIntegrationReady(draft, "create")).toBe(false);
    expect(isIntegrationReady({ ...blankIntegration("discord"), name: "d" }, "edit")).toBe(true);
  });
});

describe("approved domains", () => {
  it("takes hostnames and wildcards once each", () => {
    expect(approvedDomainProblem("*.Example.org", [])).toBeNull();
    expect(approvedDomainProblem("example", [])).toContain("Write a hostname");
    expect(approvedDomainProblem("example.org", ["example.org"])).toBe(
      "example.org is already approved.",
    );
  });
});
