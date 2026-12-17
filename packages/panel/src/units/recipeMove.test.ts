import { describe, expect, it } from "vitest";

import { askedProblem, movePlanOf, valuesOf, type MovingServer } from "./recipeMove.ts";

const POSTGRESQL = `
slug: postgresql
name: PostgreSQL
kind: app
runtime:
  image: postgres:18.0
  user: { uid: 999, gid: 999 }
  stopSignal: SIGINT
limits: { cpuMillis: 1000, memoryMiB: 512 }
ports:
  - { name: sql, containerPort: 5432 }
volumes:
  - { name: data, target: /var/lib/postgresql, sizeGiB: 1 }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
  POSTGRES_DB: { default: app }
readiness: { type: tcp, port: 5432, timeoutSeconds: 300 }
`;

const SERVER: MovingServer = {
  name: "db",
  kind: "app",
  own: [
    { key: "POSTGRES_PASSWORD", kind: "secret", value: null },
    { key: "POSTGRES_DB", kind: "value", value: "app" },
  ],
  project: [],
  mounts: [{ target: "/var/lib/postgresql", readOnly: false }],
  ports: [{ containerPort: 5432, protocol: "tcp" }],
  files: [],
};

const inheriting = (...project: MovingServer["own"]): MovingServer => ({ ...SERVER, project });

const file = (
  target: string,
  content: string,
  flags: Partial<MovingServer["files"][number]> = {},
) => ({
  target,
  content,
  executable: false,
  ...flags,
});

const edited = (yaml: string, from: string, to: string) => {
  if (!yaml.includes(from)) throw new Error(`fixture lacks ${from}`);
  return yaml.replace(from, to);
};

describe("movePlanOf", () => {
  it("says nothing changes for the same YAML", () => {
    expect(movePlanOf(POSTGRESQL, POSTGRESQL, SERVER)).toEqual({
      unavailable: null,
      blockers: [],
      changes: [],
      asks: [],
    });
  });

  it("names a new image", () => {
    const plan = movePlanOf(POSTGRESQL, edited(POSTGRESQL, "18.0", "18.1"), SERVER);
    expect(plan.changes).toEqual(["Runs postgres:18.1 instead of postgres:18.0."]);
  });

  it("names process parts and save and stop commands that change, key order aside", () => {
    const to = `${edited(
      edited(POSTGRESQL, "user: { uid: 999, gid: 999 }", "user: { gid: 999, uid: 999 }"),
      "stopSignal: SIGINT",
      "stopSignal: SIGTERM\n  cmd: [postgres, -c, fsync=on]",
    )}lifecycle: { stop: [checkpoint] }
`;
    expect(movePlanOf(POSTGRESQL, to, SERVER).changes).toEqual([
      "Starts with a new command, stop signal, and save and stop commands.",
    ]);
  });

  it("names turning IPv6 off inside", () => {
    const to = edited(POSTGRESQL, "stopSignal: SIGINT", "stopSignal: SIGINT\n  ipv4Only: true");
    expect(movePlanOf(POSTGRESQL, to, SERVER).changes).toEqual([
      "Starts with a new IPv4-only setting.",
    ]);
  });

  it("names the fixed environment a recipe brings", () => {
    const to = edited(
      POSTGRESQL,
      "stopSignal: SIGINT",
      "stopSignal: SIGINT\n  env: { HOME: /data }",
    );
    expect(movePlanOf(POSTGRESQL, to, SERVER).changes).toEqual(["Starts with a new environment."]);
  });

  it("names the variables a move hides behind fixed values or lets take effect, never a value", () => {
    const fixing = (env: string) =>
      edited(POSTGRESQL, "stopSignal: SIGINT", `stopSignal: SIGINT\n  env: ${env}`);
    const server = inheriting(
      { key: "LANG", kind: "secret", value: null },
      { key: "TZ", kind: "value", value: "dummy-tz" },
    );
    const hides = movePlanOf(
      POSTGRESQL,
      fixing("{ LANG: fixed-1, TZ: fixed-2, HOME: /x }"),
      server,
    );
    expect(hides.changes).toContain(
      "Hides the server's LANG and TZ: this revision runs fixed values of those names instead.",
    );
    const frees = movePlanOf(fixing("{ TZ: fixed-2, HOME: /x }"), fixing("{ HOME: /y }"), server);
    expect(frees.changes).toContain(
      "The server's TZ takes effect: this revision no longer fixes it.",
    );
    expect(JSON.stringify([hides, frees])).not.toMatch(/fixed-|dummy-/u);
  });

  it("refuses a revision of another kind, as the node does", () => {
    const to = edited(POSTGRESQL, "kind: app", "kind: game");
    expect(movePlanOf(POSTGRESQL, to, SERVER).unavailable).toBe(
      "This revision makes a game, and db stays an app.",
    );
  });

  it("says in one line which new variables the recipe fills itself", () => {
    const to = edited(
      POSTGRESQL,
      "  POSTGRES_DB:",
      "  ADMIN_TOKEN: { secret: true, generate: { length: 24 } }\n  PGTZ: { default: UTC }\n  MOTD: { default: hi }\n  POSTGRES_DB:",
    );
    expect(movePlanOf(POSTGRESQL, to, SERVER).changes).toEqual([
      "Sets PGTZ and MOTD, and generates a secret for ADMIN_TOKEN.",
    ]);
    const inherited = inheriting({ key: "PGTZ", kind: "value", value: "CET" });
    expect(movePlanOf(POSTGRESQL, to, inherited).changes).toEqual([
      "Sets MOTD, and generates a secret for ADMIN_TOKEN.",
    ]);
    expect(movePlanOf(POSTGRESQL, to, { ...SERVER, project: null }).changes).toEqual([
      "Sets PGTZ and MOTD, and generates a secret for ADMIN_TOKEN, unless the project sets them.",
    ]);
  });

  it("makes up a secret held as an empty plain value", () => {
    const to = edited(
      POSTGRESQL,
      "  POSTGRES_DB:",
      "  ADMIN_TOKEN: { secret: true, generate: { length: 24 } }\n  POSTGRES_DB:",
    );
    const server = {
      ...SERVER,
      own: [...SERVER.own, { key: "ADMIN_TOKEN", kind: "value", value: "" }],
    } as const;
    expect(movePlanOf(POSTGRESQL, to, server).changes).toEqual([
      "Generates a secret for ADMIN_TOKEN.",
    ]);
  });

  it("asks for a new required variable, unless the project sets it, and lets it be left empty when the project cannot be read", () => {
    const to = edited(
      POSTGRESQL,
      "  POSTGRES_DB:",
      "  REPLICA_OF: { required: true, description: Primary host }\n  POSTGRES_DB:",
    );
    const plan = movePlanOf(POSTGRESQL, to, SERVER);
    expect(plan.asks.map((ask) => [ask.variable.key, ask.problem, ask.optional])).toEqual([
      ["REPLICA_OF", null, false],
    ]);
    const inherited = inheriting({ key: "REPLICA_OF", kind: "value", value: "primary" });
    expect(movePlanOf(POSTGRESQL, to, inherited).asks).toEqual([]);
    const [unsure] = movePlanOf(POSTGRESQL, to, { ...SERVER, project: null }).asks;
    expect(unsure?.optional).toBe(true);
    expect(unsure === undefined ? null : askedProblem(unsure, "")).toBeUndefined();
    expect(unsure === undefined ? null : valuesOf([unsure], {})).toEqual({});
  });

  it("asks again for a value the new revision refuses, the server's own or its project's, default or not", () => {
    const typed = edited(
      POSTGRESQL,
      "POSTGRES_DB: { default: app }",
      "POSTGRES_DB: { type: integer }",
    );
    expect(movePlanOf(POSTGRESQL, typed, SERVER).asks.map((ask) => ask.problem)).toEqual([
      "POSTGRES_DB must be a whole number, such as 7 or -3",
    ]);
    const bounded = edited(
      POSTGRESQL,
      "  POSTGRES_DB:",
      "  SLOTS: { type: integer, min: 1, max: 100, default: '10' }\n  POSTGRES_DB:",
    );
    const inherited = inheriting({ key: "SLOTS", kind: "value", value: "500" });
    const plan = movePlanOf(POSTGRESQL, bounded, inherited);
    expect(plan.asks.map((ask) => ask.problem)).toEqual(["SLOTS must be between 1 and 100"]);
    expect(plan.changes).toEqual([]);
  });

  it("tells rewritten files from edits it replaces, flags included", () => {
    const from = `${POSTGRESQL}managedFiles:
  - { target: /var/lib/postgresql/a.conf, content: "a = 1" }
  - { target: /var/lib/postgresql/b.conf, content: "b = 1" }
  - { target: /var/lib/postgresql/run.sh, content: "run" }
  - { target: /var/lib/postgresql/c.conf, content: "c = 1" }
`;
    const to = `${POSTGRESQL}managedFiles:
  - { target: /var/lib/postgresql/a.conf, content: "a = 2" }
  - { target: /var/lib/postgresql/b.conf, content: "b = 2" }
  - { target: /var/lib/postgresql/run.sh, content: "run", executable: true }
  - { target: /var/lib/postgresql/d.conf, content: "d = 1" }
`;
    const server: MovingServer = {
      ...SERVER,
      files: [
        file("/var/lib/postgresql/a.conf", "a = 1"),
        file("/var/lib/postgresql/b.conf", "b = 1", { executable: true }),
        file("/var/lib/postgresql/run.sh", "run"),
        file("/var/lib/postgresql/c.conf", "c = 9"),
      ],
    };
    expect(movePlanOf(from, to, server).changes).toEqual([
      "Replaces /var/lib/postgresql/a.conf.",
      "Replaces /var/lib/postgresql/b.conf, edited by someone: those changes are lost.",
      "Replaces /var/lib/postgresql/run.sh.",
      "Adds the file /var/lib/postgresql/d.conf.",
      "Stops managing /var/lib/postgresql/c.conf, edited by someone. It stays in the volume as it was last written.",
    ]);
  });

  it("says a dropped file that renders a secret is blanked now, and only a file in a volume stays", () => {
    const from = `${POSTGRESQL}managedFiles:
  - { target: /var/lib/postgresql/app.conf, content: "pw={{POSTGRES_PASSWORD}}" }
  - { target: /var/lib/postgresql/help.txt, content: 'set \\{{POSTGRES_PASSWORD}}' }
  - { target: /etc/motd, content: "hi" }
`;
    const server: MovingServer = {
      ...SERVER,
      files: [
        file("/var/lib/postgresql/app.conf", "pw={{POSTGRES_PASSWORD}}"),
        file("/var/lib/postgresql/help.txt", "set \\{{POSTGRES_PASSWORD}}"),
        file("/etc/motd", "hi"),
      ],
    };
    expect(movePlanOf(from, POSTGRESQL, server).changes).toEqual([
      "Stops managing /var/lib/postgresql/app.conf and blanks the secrets in it now, before any restart.",
      "Stops managing /var/lib/postgresql/help.txt. It stays in the volume as it was last written.",
      "Stops managing /etc/motd.",
    ]);
    // The node writes nothing there: a file of the container's own, or a read-only mount.
    const readOnly = { ...server, mounts: [{ target: "/var/lib/postgresql", readOnly: true }] };
    expect(movePlanOf(from, POSTGRESQL, { ...server, mounts: [] }).changes).toContain(
      "Stops managing /var/lib/postgresql/app.conf.",
    );
    expect(movePlanOf(from, POSTGRESQL, readOnly).changes).toContain(
      "Stops managing /var/lib/postgresql/app.conf. It stays in the volume as it was last written.",
    );
  });

  it("blocks a new volume the server does not mount, and keeps its ports as they are", () => {
    const to = edited(
      edited(POSTGRESQL, "containerPort: 5432 }", "containerPort: 5433 }"),
      "sizeGiB: 1 }",
      "sizeGiB: 1 }\n  - { name: wal, target: /wal }",
    );
    const plan = movePlanOf(POSTGRESQL, to, SERVER);
    expect(plan.blockers).toEqual([
      "It needs a volume at /wal (wal). Mount one in Settings first.",
    ]);
    expect(plan.changes).toEqual([
      "Port 5433/tcp is not opened for it. Add it under Network.",
      "Port 5432/tcp stays open. Remove it under Network if unused.",
    ]);
  });

  it("warns that volumes refuse a new user, and that changed steps need an Update", () => {
    const to = `${edited(POSTGRESQL, "uid: 999, gid: 999", "uid: 70, gid: 70")}install:
  - { name: Seed, shell: { script: "true" } }
`;
    expect(movePlanOf(POSTGRESQL, to, SERVER).changes).toEqual([
      "Starts with a new user.",
      "Runs as 70:70 instead of 999:999. Volumes that belong to 999:999 refuse it, unless they are shared.",
      "Its install or update steps changed. Run Update afterwards to apply them.",
    ]);
  });
});
