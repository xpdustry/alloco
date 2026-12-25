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
import { draftChanged, freeBlock, laneOf, laneProblem, strandedBy } from "./portLayout.ts";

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

  it("offers the next free block when a range overlaps another organisation's", () => {
    const problem = laneProblem([laneOf(range, 0)], 0, [
      { name: "Other", span: { fromPort: 25_050, toPort: 25_149 } },
    ]);
    expect(problem?.message).toBe("Overlaps Other's range (25050–25149).");
    expect(problem?.fix).toEqual({ fromPort: 25_150, toPort: 25_249 });
    expect(freeBlock([{ fromPort: 1024, toPort: 65_535 }], 10)).toBeNull();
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
