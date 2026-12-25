import { assert, describe, it } from "@effect/vitest";

import { ContainerId, type ContainerSummary } from "./EngineTypes.ts";
import { Label, type Labels } from "./Labels.ts";
import {
  holdingOf,
  installationTag,
  namedFor,
  slugOf,
  straysOf,
  unitContainerName,
} from "./UnitContainer.ts";

const UNIT = "unt_7k2m9q";
const TAG = installationTag("test");
const LEGACY = `alloco.test.${UNIT}`;
const READABLE = `acme-games-survival.${UNIT}.${TAG}`;
const NAMES = { organisation: "Acme", project: "Games", unit: "Survival" };

const container = (
  id: string,
  name: string,
  labels: Labels = server,
  state = "running",
): ContainerSummary => ({ id: ContainerId.make(id), name, image: "paper", state, labels });

const server = { [Label.unit]: UNIT, [Label.kind]: "server" };
const recorded = (id: string) => new Map([[UNIT, id]]);
const NONE = new Map<string, string>();

const holderOf = (found: ReadonlyArray<ContainerSummary>, record = NONE) =>
  holdingOf("test", found, record).holders.get(UNIT)?.id;

describe("runtime/engine/UnitContainer", () => {
  describe("names", () => {
    it.each([
      ["Café Crème", "cafe-creme"],
      ["  Ünïcödé -- Wörld!! ", "unicode-world"],
      ["🎮 Mindustry サーバー", "mindustry"],
      ["サーバー🎮", ""],
      ["___", ""],
      ["ﬁve", "five"],
      ["a.b_c", "a-b-c"],
    ])("slugs %j as %j", (text, slug) => {
      assert.strictEqual(slugOf(text, 24), slug);
    });

    it("caps a slug, never ending it on a dash", () => {
      assert.strictEqual(slugOf("abcdefghijklmno pqrst", 16), "abcdefghijklmno");
      assert.strictEqual(slugOf("x".repeat(40), 16), "x".repeat(16));
    });

    it("reads org, project and unit, then the unit ID and the installation's tag", () => {
      assert.strictEqual(
        unitContainerName("test", UNIT, {
          organisation: "Xpdustry",
          project: "Mindustry",
          unit: "Survival",
        }),
        `xpdustry-mindustry-survival.${UNIT}.${TAG}`,
      );
    });

    it("leaves out parts that slug to nothing, and all of them if need be", () => {
      assert.strictEqual(
        unitContainerName("test", UNIT, { organisation: "🎮", project: "Games", unit: "" }),
        `games.${UNIT}.${TAG}`,
      );
      assert.strictEqual(
        unitContainerName("test", UNIT, { organisation: "", project: "サーバー", unit: "!!" }),
        `${UNIT}.${TAG}`,
      );
    });

    it("stays a DNS label however long the names", () => {
      const long = "Very Long Name ".repeat(10);
      const name = unitContainerName("test", "unt_0000000000aaaaaaaaaaaaaaaa", {
        organisation: long,
        project: long,
        unit: long,
      });
      assert.isAtMost(name.split(".")[0]?.length ?? 99, 58);
      assert.match(name, /^[a-z0-9-]+\.unt_[0-9a-z]+\.[0-9a-z]{4}$/u);
    });

    it("tags each installation with 4 stable Crockford digits", () => {
      assert.match(TAG, /^[0-9abcdefghjkmnpqrstvwxyz]{4}$/u);
      assert.strictEqual(installationTag("test"), TAG);
      assert.notStrictEqual(installationTag("other"), TAG);
      assert.notStrictEqual(
        unitContainerName("test", UNIT, NAMES),
        unitContainerName("other", UNIT, NAMES),
      );
    });

    it("knows the legacy name and readable ones under any slugs, never another installation's", () => {
      assert.isTrue(namedFor("test", UNIT, LEGACY));
      assert.isTrue(namedFor("test", UNIT, READABLE));
      assert.isTrue(namedFor("test", UNIT, `renamed-since.${UNIT}.${TAG}`));
      assert.isTrue(namedFor("test", UNIT, `${UNIT}.${TAG}`));
      assert.isFalse(namedFor("other", UNIT, READABLE));
      assert.isFalse(namedFor("test", UNIT, `Bad_Slug.${UNIT}.${TAG}`));
      assert.isFalse(namedFor("test", UNIT, `x.unt_other.${TAG}`));
      assert.isFalse(namedFor("test", UNIT, "paper-copy"));
    });
  });

  describe("holders", () => {
    it("takes the one named for the unit when none is recorded, legacy or readable", () => {
      assert.strictEqual(holderOf([container("old", LEGACY)]), "old");
      assert.strictEqual(holderOf([container("new", READABLE)]), "new");
      assert.strictEqual(
        holderOf([container("new", READABLE), container("stray", "paper-copy")]),
        "new",
      );
    });

    it("keeps the recorded container whatever its name, beside a copy named for the unit", () => {
      for (const states of [
        ["running", "running"],
        ["paused", "running"],
        ["exited", "running"],
      ] as const) {
        const found = [
          container("old", LEGACY, server, states[0]),
          container("copy", READABLE, server, states[1]),
        ];
        const holding = holdingOf("test", found, recorded("old"));
        assert.strictEqual(holding.holders.get(UNIT)?.id, "old", states.join("/"));
        assert.deepStrictEqual(
          holding.strays.map((stray) => stray.id),
          ["copy"],
        );
      }
      assert.strictEqual(
        holderOf([container("old", LEGACY), container("new", READABLE)], recorded("new")),
        "new",
      );
      assert.strictEqual(holderOf([container("odd", "renamed-by-hand")], recorded("odd")), "odd");
    });

    it("refuses to pick between several named for a unit with none recorded", () => {
      const found = [container("old", LEGACY), container("new", READABLE)];
      for (const record of [NONE, recorded("gone")]) {
        const holding = holdingOf("test", found, record);
        assert.isFalse(holding.holders.has(UNIT));
        assert.deepStrictEqual(
          holding.ambiguous.get(UNIT)?.map((found) => found.id),
          ["old", "new"],
        );
        assert.deepStrictEqual(
          holding.strays.map((stray) => stray.id),
          ["old", "new"],
        );
      }
    });

    it("never takes another installation's, another kind's or another unit's container", () => {
      assert.isUndefined(holdingOf("other", [container("a", LEGACY)], NONE).holders.get(UNIT));
      assert.isUndefined(
        holderOf([container("b", READABLE, { ...server, [Label.kind]: "helper" })]),
      );
      assert.isUndefined(
        holderOf([container("c", READABLE, { ...server, [Label.unit]: "unt_x" })]),
      );
      assert.isUndefined(holderOf([]));
    });

    it("reports every server-labelled container that holds no unit", () => {
      const found = [
        container("held", LEGACY),
        container("copy", "paper-copy"),
        container("helper", "x", { [Label.kind]: "helper" }),
      ];
      assert.deepStrictEqual(
        straysOf("test", found, NONE).map((stray) => stray.id),
        ["copy"],
      );
    });
  });
});
