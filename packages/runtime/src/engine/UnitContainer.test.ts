import { assert, it } from "@effect/vitest";

import { ContainerId, type ContainerSummary } from "./EngineTypes.ts";
import { Label, type Labels } from "./Labels.ts";
import * as UnitContainer from "./UnitContainer.ts";

const UNIT = "unt_7k2m9q";
const TAG = UnitContainer.installationTag("test");
const NAMED = `acme-games-survival.${UNIT}.${TAG}`;
const RENAMED = `acme-games-creative.${UNIT}.${TAG}`;
const SERVER = { [Label.unit]: UNIT, [Label.kind]: "server" };

const nameOf = (organisation: string, project: string, unit: string, installation = "test") =>
  UnitContainer.unitContainerName(installation, UNIT, { organisation, project, unit });

/** Each container by its ID, and the ID recorded for the unit. */
const holding = (
  found: Readonly<Record<string, string>>,
  { recorded = "", labels = SERVER }: { recorded?: string; labels?: Labels } = {},
): {
  readonly holder: string | undefined;
  readonly ambiguous: ReadonlyArray<string> | undefined;
  readonly strays: ReadonlyArray<string>;
} => {
  const containers = Object.entries(found).map(([id, name]): ContainerSummary => ({
    id: ContainerId.make(id),
    name,
    image: "paper",
    state: "running",
    labels,
  }));
  const all = UnitContainer.holdingOf("test", containers, new Map([[UNIT, recorded]]));
  return {
    holder: all.holders.get(UNIT)?.id,
    ambiguous: all.ambiguous.get(UNIT)?.map(({ id }) => id),
    strays: all.strays.map(({ id }) => id),
  };
};

it.each([
  ["Café Crème", "cafe-creme"],
  ["  Ünïcödé -- Wörld!! ", "unicode-world"],
  ["🎮 Mindustry サーバー", "mindustry"],
  ["サーバー🎮", ""],
  ["ﬁve a.b_c", "five-a-b-c"],
  ["abcdefghijklmnopqrstuvw xyz", "abcdefghijklmnopqrstuvw"],
])("slugs %j as %j", (text, slug) => {
  assert.strictEqual(UnitContainer.slugOf(text, 24), slug);
});

it("names a container after its organisation, project and server, as far as they are readable", () => {
  assert.strictEqual(nameOf("Acme", "Games", "Survival"), NAMED);
  assert.strictEqual(nameOf("🎮", "Games", ""), `games.${UNIT}.${TAG}`);
  assert.strictEqual(nameOf("", "サーバー", "!!"), `${UNIT}.${TAG}`);
  assert.notStrictEqual(nameOf("Acme", "Games", "Survival", "other"), NAMED);
  const long = "Very Long Name ".repeat(10);
  assert.match(nameOf(long, long, long), /^[a-z0-9-]{1,58}\.unt_[0-9a-z]+\.[0-9a-z]{4}$/u);
});

it("knows its names under any slugs, never another installation's", () => {
  const isNamed = (name: string) => UnitContainer.namedFor("test", UNIT, name);
  assert.isTrue([NAMED, RENAMED, `${UNIT}.${TAG}`].every(isNamed));
  const others = [`Bad_Slug.${UNIT}.${TAG}`, `x.unt_other.${TAG}`, "paper-copy", `.${UNIT}.${TAG}`];
  assert.isFalse(others.some(isNamed));
  assert.isFalse(UnitContainer.namedFor("other", UNIT, NAMED));
});

it("takes the recorded container whatever its name, else the only one named for the unit", () => {
  const both = { old: RENAMED, new: NAMED };
  assert.deepInclude(holding({ old: RENAMED }), { holder: "old", strays: [] });
  assert.deepInclude(holding({ new: NAMED, copy: "paper-copy" }), {
    holder: "new",
    strays: ["copy"],
  });
  assert.deepInclude(holding(both, { recorded: "old" }), { holder: "old", strays: ["new"] });
  assert.deepInclude(holding(both, { recorded: "new" }), { holder: "new", strays: ["old"] });
  assert.strictEqual(holding({ odd: "by-hand" }, { recorded: "odd" }).holder, "odd");
});

it("never guesses between two, nor takes another kind's or unit's container", () => {
  assert.deepStrictEqual(holding({ old: RENAMED, new: NAMED }, { recorded: "gone" }), {
    holder: undefined,
    ambiguous: ["old", "new"],
    strays: ["old", "new"],
  });
  const helper = { labels: { ...SERVER, [Label.kind]: "helper" } };
  assert.deepInclude(holding({ a: NAMED }, helper), { holder: undefined, strays: [] });
  const other = { labels: { ...SERVER, [Label.unit]: "unt_x" } };
  assert.deepInclude(holding({ a: NAMED }, other), { holder: undefined, strays: ["a"] });
});
