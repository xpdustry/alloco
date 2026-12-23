import { describe, expect, it } from "vitest";

import { actorDisplay } from "./actor.ts";
import { KNOWN_VERBS, localSentence, pluralOf, readVerb, runSearchOf } from "./verbs.ts";

describe("History lines about projects", () => {
  it("read as what happened to the project", () => {
    expect(readVerb("project.created", { name: "survival" }).before).toBe(
      "Created project survival",
    );
    const renamed = readVerb("project.renamed", { from: "survival", to: "arena" });
    expect([renamed.before, renamed.note]).toEqual([
      "Renamed the project to arena",
      "Was survival",
    ]);
    const deleted = readVerb("project.deleted", { name: "arena" });
    expect([deleted.before, deleted.glyph]).toEqual(["Deleted project arena", "delete"]);
  });
});

describe("History lines about server edits", () => {
  it("say each change as it was and is, and only that the rest changed", () => {
    const edit = readVerb("unit.updated", {
      cpuMillis: 2000,
      wasCpuMillis: 1000,
      memoryMiB: 2048,
      wasMemoryMiB: 1024,
      name: "arena",
      wasName: "survival",
      revision: 4,
      wasRevision: 3,
      startOrder: true,
    });
    expect(localSentence(edit)).toBe("Changed settings");
    expect(edit.note?.split("\n")).toEqual([
      "Renamed from survival to arena",
      "CPU 1 core → 2 cores",
      "Memory 1 GiB → 2 GiB",
      "Moved from revision 3 to 4",
      "Changed its start order",
    ]);
  });
});

describe("History lines about redeploys", () => {
  it("say whether the digest moved, by its short hash, even behind a registry port", () => {
    const moved = readVerb("unit.redeploy", {
      image: "registry.example:5000/web:1",
      from: `registry.example:5000/web@sha256:${"a".repeat(64)}`,
      to: `registry.example:5000/web@sha256:${"b".repeat(64)}`,
      changed: true,
    });
    expect([moved.after, moved.note]).toEqual([
      "on a new image digest",
      `${"a".repeat(12)} → ${"b".repeat(12)}`,
    ]);
    const forced = readVerb("unit.redeploy", {
      from: `ghcr.io/web@sha256:${"c".repeat(64)}`,
      to: `ghcr.io/web@sha256:${"c".repeat(64)}`,
      changed: false,
    });
    expect([forced.after, forced.note]).toEqual(["on the same image digest", "c".repeat(12)]);
  });
});

describe("the Console link of a History line", () => {
  const at = "2026-12-01T10:05:00.000Z";

  it("names the run the line is about", () => {
    expect(runSearchOf({ verb: "unit.exited.unknown", detail: { runId: "run_1" }, at })).toBe(
      "?run=run_1",
    );
  });

  it("names the moment a server halted, to find the run that crashed by then", () => {
    expect(runSearchOf({ verb: "unit.halted", detail: {}, at })).toBe(
      `?crashed=${encodeURIComponent(at)}`,
    );
  });

  it("adds nothing to any other line", () => {
    expect(runSearchOf({ verb: "unit.started", detail: {}, at })).toBe("");
  });
});

describe("a start that stopped waiting for its dependencies", () => {
  it("counts the dependencies that were late", () => {
    expect(readVerb("unit.start.waitTimedOut", { dependencies: 1 }).after).toBe(
      "without a dependency that was not ready in time",
    );
    expect(readVerb("unit.start.waitTimedOut", { dependencies: 3 }).after).toBe(
      "without 3 dependencies that were not ready in time",
    );
  });

  it("reads older lines by how long they waited", () => {
    expect(readVerb("unit.start.waitTimedOut", { waitedMs: 300_000 }).after).toBe(
      "after dependency wait timed out (5 min)",
    );
  });
});

describe("Access changes", () => {
  it("distinguishes the affected person from the actor and names every invited place", () => {
    const update = readVerb("access.member.updated", { member: "sara", role: "Operator" });
    expect(update.before).toBe("Changed sara’s role to Operator");
    const invite = readVerb("access.invite.created", {
      role: "Viewer",
      places: "games / hub, games / test",
    });
    expect(invite.note).toBe("games / hub, games / test");
    expect(
      readVerb("access.token.created", { tokenId: "tok_123456789", expires: "never" }).before,
    ).toBe("Created API token …456789");
    expect(
      readVerb("access.token.created", { tokenId: "tok_123456789", grants: "owner" }).note,
    ).toBe("Same as its owner’s account");
  });
});

describe("Role changes", () => {
  it("say what a role was given and what was taken away", () => {
    const changed = readVerb("access.role.updated", {
      role: "Moderator",
      added: "console.read console.send",
      removed: "files.write",
    });
    expect(changed.before).toBe("Changed role Moderator");
    expect(changed.note).toBe(
      "Added View console and logs, Send console commands. Took away Edit files and create backups",
    );
    expect(
      readVerb("access.role.created", { role: "Moderator", permissions: "settings.read" }).note,
    ).toBe("Gives View settings and builds");
  });

  it("read an entry written while roles held levels as the change alone", () => {
    const old = readVerb("access.role.updated", {
      roleId: "rol_k7m4t9",
      role: "Moderator",
      console: "write",
      power: "read",
      data: "full",
      config: "none",
      network: "read",
      access: "none",
      node: "none",
    });
    expect([old.before, old.note]).toEqual(["Changed role Moderator", null]);
    expect(readVerb("access.role.created", { role: "Old", console: "read" }).note).toBeNull();
  });
});

describe("Running commands made one permission", () => {
  it("names who no longer holds it, where, what that stops, and how to give it back", () => {
    const lost = readVerb("access.exec.lost", {
      count: "2",
      people: "ada: acme › games › paper\nfay: vetted",
      tokenCount: "1",
      tokens: "API token …000001 of ada: acme › web",
      lost: "per_1@unit:unt_1 per_2@org:org_2 tok_1@project:prj_2",
    });
    expect(lost.before).toBe(
      "Made running commands in a container one permission: 2 people and 1 API token no longer hold it",
    );
    expect(lost.note?.split("\n")).toEqual([
      "Where listed, they can no longer run commands or give a role that holds it.",
      "Give these people a role that holds “Run commands in the container”:",
      "ada: acme › games › paper",
      "fay: vetted",
      "Their owners can add “Run commands in the container” to these API tokens:",
      "API token …000001 of ada: acme › web",
    ]);
  });

  it("speaks of one, and of people or tokens alone", () => {
    const person = readVerb("access.exec.lost", {
      count: "1",
      people: "ada: acme",
      tokenCount: "0",
      tokens: "",
    });
    expect(person.before).toContain(": 1 person no longer holds it");
    expect(person.note).not.toContain("API tokens:");
    const token = readVerb("access.exec.lost", {
      count: "0",
      people: "",
      tokenCount: "1",
      tokens: "API token …000001 of ada: acme",
    });
    expect(token.before).toContain(": 1 API token no longer holds it");
    expect(token.note).not.toContain("these people");
  });
});

describe("Server shares", () => {
  const share = { server: "paper", receivingOrganisationId: "org_receiver" };

  it("name the other organisation from each side", () => {
    const received = { ...share, sourceOrganisation: "acme" };
    expect(readVerb("access.share.created", share).before).toBe("Shared paper with org_receiver");
    expect(readVerb("access.share.revoked", share).before).toBe(
      "Stopped sharing paper with org_receiver",
    );
    expect(readVerb("access.share.created", received).before).toBe(
      "Shared paper from acme with this organisation",
    );
    expect(readVerb("access.share.revoked", received).before).toBe(
      "Stopped sharing paper from acme with this organisation",
    );
  });

  it("say what was deleted when that ended one", () => {
    const noteOf = (because?: string) =>
      readVerb("access.share.revoked", because === undefined ? share : { ...share, because }).note;
    expect(noteOf()).toBeNull();
    expect(noteOf("server_deleted")).toBe("The server was deleted");
    expect(noteOf("organisation_deleted")).toBe("The other organisation was deleted");
  });

  it("say the other organisation acted, not alloco or a removed account", () => {
    expect(actorDisplay({ actor: "other-organisation", actorName: null })).toEqual({
      kind: "organisation",
      name: "The other organisation",
      owner: null,
      removed: false,
    });
  });
});

describe("Unit-scoped local sentences", () => {
  it("never leaves a dangling preposition or double space for any known verb", () => {
    const sample = {
      name: "demo",
      from: "old",
      to: "new",
      hostname: "example.com",
      zone: "example.com",
      key: "SECRET",
      volume: "data",
      version: "1.0.0",
      crashes: 3,
      dependencies: 2,
      waitedMs: 120_000,
      changed: true,
    };
    for (const verb of KNOWN_VERBS) {
      const text = localSentence(readVerb(verb, sample));
      expect(text, verb).not.toBe("");
      expect(text, verb).toBe(text.trim());
      expect(text, verb).not.toContain("  ");
      expect(text, verb).not.toMatch(/\b(?:of|in|for|on)$/iu);
    }
  });
});

describe("Groups of the same entry", () => {
  it("say how many in every sentence, on a server's own page too", () => {
    const grouped = KNOWN_VERBS.filter((verb) => pluralOf(verb) !== null);
    // The node files console commands by the stretch: a count of entries would read as commands.
    expect(grouped.filter((verb) => pluralOf(verb)?.stretch !== undefined)).toEqual([
      "unit.console.sent",
    ]);
    const counted = grouped.filter((verb) => pluralOf(verb)?.stretch === undefined);
    expect(counted).toEqual([
      "unit.start",
      "unit.start.now",
      "unit.stop",
      "unit.exec",
      "unit.forward",
      "secret.revealed",
    ]);
    for (const verb of counted) {
      const wording = pluralOf(verb)?.wording("7+", { port: 25565, key: "TOKEN" });
      if (wording === undefined) throw new Error(verb);
      expect(`${wording.before} ${wording.after}`).toContain("7+");
      expect(localSentence({ ...readVerb(verb, {}), ...wording })).toContain("7+");
    }
  });

  it("read naturally", () => {
    const say = (verb: string, detail = {}) => {
      const wording = pluralOf(verb)?.wording("14", detail);
      return [wording?.before, "survival", wording?.after].filter(Boolean).join(" ");
    };
    expect(say("unit.exec")).toBe("Ran 14 commands in survival");
    expect(say("unit.start")).toBe("Requested start of survival 14 times");
    expect(say("unit.start.now")).toBe(
      "Requested start of survival 14 times without waiting for dependencies",
    );
    expect(say("unit.forward", { port: 25565 })).toBe("Forwarded port 25565 of survival 14 times");
    expect(pluralOf("secret.revealed")?.wording("3", { key: "TOKEN" })).toMatchObject({
      before: "Revealed secret TOKEN",
      after: "3 times",
    });
  });
});
