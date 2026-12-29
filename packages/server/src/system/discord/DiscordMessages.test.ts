import { assert, describe, it } from "@effect/vitest";
import * as Formatter from "effect/Formatter";

import * as Messages from "./DiscordMessages.ts";
import { pingedBy, problemsOf } from "./FakeDiscord.ts";

const problem: Messages.Problem = {
  kind: "backup_failed",
  severity: "critical",
  state: "open",
  summary: "The backup of world failed.",
  occurrences: 1,
  raisedAt: 0,
  calmAt: null,
  unit: null,
  project: "smp",
  link: null,
};

const NOBODY: Messages.Pings = { users: [], roles: [] };
const USER = "118800000000000010";
const ROLE = "1188000000000000020";
const PINGS: Messages.Pings = { users: [USER], roles: [ROLE] };
const SILENT = 1 << 12;

describe("system/discord/Messages", () => {
  it("pings the chosen users and roles with a new problem, and nobody its names mention", () => {
    const name = `@everyone @here <@&${ROLE}> <@${USER}> <@&1188000000000000021>`;
    const named = { ...problem, unit: name, project: name, summary: name };
    const message = Messages.problemMessage(named, PINGS, true);
    assert.deepStrictEqual(message.allowed_mentions, { parse: [], users: [USER], roles: [ROLE] });
    // Once each: their own line, not the names.
    assert.deepStrictEqual(pingedBy({ ...message }), [`<@&${ROLE}>`, `<@${USER}>`]);
  });

  it("pings aloud for a warning too, which is silent otherwise", () => {
    const warning = { ...problem, severity: "warning" as const };
    const flags = (pings: Messages.Pings) =>
      Messages.problemMessage(warning, pings, true).flags ?? 0;
    assert.strictEqual(flags(NOBODY) & SILENT, SILENT);
    assert.strictEqual(flags(PINGS) & SILENT, 0);
  });

  it("keeps the highlight while a problem is open, and lets go of it once seen or over", () => {
    const pinged = (state: Messages.Problem["state"]) =>
      pingedBy({ ...Messages.problemMessage({ ...problem, state }, PINGS, false) });
    assert.lengthOf(pinged("open"), 2);
    assert.isEmpty([...pinged("acknowledged"), ...pinged("resolved")]);
  });

  it("pings nobody with a test, or starts and stops", () => {
    const entry = { verb: "stopped" as const, unit: `<@${USER}>`, project: "smp", at: 0 };
    for (const message of [
      Messages.testMessage("xpdustry", PINGS, 0),
      Messages.activityMessage([entry]),
    ]) {
      assert.deepStrictEqual(message.allowed_mentions, { parse: [] });
    }
    // A test still names them, so a wrong ID shows.
    assert.include(Formatter.format(Messages.testMessage("xpdustry", PINGS, 0)), `<@&${ROLE}>`);
  });

  it("shows people's names as written: no markdown, link, mention or line break of theirs", () => {
    const name = "@everyone **free** [nitro](https://x.example) <@&1> `x`\n# big\n+ list";
    const text = Messages.plain(name);
    // Each character Discord reads as markdown, a link or a mention comes escaped.
    assert.notMatch(text, /(?<!\\)[*_~`|>#[\]()<@:+\n]/u);
    assert.strictEqual(text.replaceAll("\\", ""), name.replaceAll("\n", " "));
    const message = Messages.problemMessage(
      { ...problem, unit: name, summary: name },
      NOBODY,
      true,
    );
    assert.deepStrictEqual(message.allowed_mentions, { parse: [] });
    assert.notMatch(Formatter.format(message), /(?<!\\)@everyone/u);
  });

  it("stays within what Discord takes, however long the names", () => {
    const long = {
      ...problem,
      // Every character escaped: each name takes twice its length in the message.
      unit: "_".repeat(64),
      project: "-".repeat(64),
      summary: "*".repeat(512),
    };
    const activity = Array.from({ length: Messages.LIST_MAX }, () => ({
      verb: "deployed" as const,
      unit: "_".repeat(64),
      project: "-".repeat(64),
      at: 0,
    }));
    const full: Messages.Pings = {
      users: Array.from({ length: 10 }, () => USER),
      roles: Array.from({ length: 10 }, () => ROLE),
    };
    for (const [body, method] of [
      [Messages.problemMessage(long, full, true), "POST"],
      [Messages.problemMessage({ ...long, state: "resolved", calmAt: 1 }, full, false), "PATCH"],
      [
        Messages.summaryMessage(
          Array.from({ length: 50 }, () => long),
          null,
          full,
          true,
        ),
        "POST",
      ],
      [Messages.activityMessage(activity), "POST"],
      [Messages.testMessage("o".repeat(64), full, 0), "POST"],
    ] as const) {
      const query = { with_components: "true", wait: "true" };
      assert.deepStrictEqual(problemsOf(method, query, { ...body }), [], method);
    }
  });
});
