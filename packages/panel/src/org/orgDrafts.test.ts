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
  draftChanged,
  freeBlock,
  growBlock,
  laneOf,
  laneProblem,
  laneRoom,
  shrinkBlock,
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
    const problem = laneProblem([laneOf(range, 0)], 0, [other]);
    expect(problem?.message).toBe("Overlaps Other's range 25050–25149.");
    expect(problem?.fixes).toEqual([
      { label: "Shrink to 50 ports", span: { fromPort: 25_000, toPort: 25_049 } },
      { label: "Move to 25150–25249", span: { fromPort: 25_150, toPort: 25_249 } },
    ]);
    expect(freeBlock([{ fromPort: 1024, toPort: 65_535 }], 10)).toBeNull();
  });

  it("offers to shrink a range that runs past the highest port", () => {
    const problem = laneProblem([{ key: 0, start: "65500", size: "100" }], 0, []);
    expect(problem?.message).toBe("That ends at 65599, past 65535. From 65500, 36 ports fit.");
    expect(problem?.fixes).toEqual([
      { label: "Shrink to 36 ports", span: { fromPort: 65_500, toPort: 65_535 } },
    ]);
  });

  it("refuses a quick step that would run into the next range, and says why", () => {
    const lanes = [laneOf({ fromPort: 24_990, toPort: 24_999 }, 0), laneOf(range, 1)];
    const room = laneRoom(lanes, 0, []);
    expect(room?.size).toBe(10);
    expect(growBlock(10, 1, room)).toBe("Cannot grow: port 25000 is in your range 25000–25099.");
    const roomy = laneRoom(
      [laneOf({ fromPort: 24_970, toPort: 24_979 }, 0), laneOf(range, 1)],
      0,
      [],
    );
    expect(growBlock(10, 10, roomy)).toBeNull();
    expect(growBlock(10, 100, roomy)).toBe(
      "Only 20 more ports fit: port 25000 is in your range 25000–25099.",
    );
    expect(growBlock(1, 100, laneRoom([{ key: 0, start: "25040", size: "1" }], 0, [other]))).toBe(
      "Only 9 more ports fit: port 25050 belongs to Other's range.",
    );
  });

  it("refuses shrinking past a port in use", () => {
    expect(shrinkBlock(range, [25_099])).toBe("Port 25099 is in use.");
    expect(shrinkBlock(range, [25_000])).toBeNull();
    expect(shrinkBlock({ fromPort: 25_000, toPort: 25_000 }, [])).toBe(
      "A range has at least 1 port.",
    );
  });

  it("names the ports in use that a smaller range leaves out", () => {
    const smaller = laneOf({ fromPort: 25_000, toPort: 25_009 }, 0);
    expect(strandedBy([smaller], [range], [25_005, 25_050])).toEqual([
      { key: 0, ports: [25_050], was: range },
    ]);
    expect(draftChanged([smaller], [range])).toBe(true);
    expect(draftChanged([laneOf(range, 0)], [range])).toBe(false);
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
