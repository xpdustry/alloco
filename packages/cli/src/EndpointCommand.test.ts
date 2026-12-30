/** What the commands of the table send, and what they print of the answer. */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { InteractiveErr } from "./CliRender.ts";
import {
  alloco,
  type Answer,
  CURSOR,
  node,
  OPERATION,
  operationAt,
  parsed,
  PROJECT,
  UNIT,
  unitJson,
} from "./TestApi.ts";

const ID = "01m83gn9e8ef7bz15dxksj99sv";
const [ORG, ROLE, PERSON, PORT] = [`org_${ID}`, `rol_${ID}`, `per_${ID}`, `prt_${ID}`] as const;
const [DOMAIN, INTEGRATION, POLICY, FILE] = [
  `dom_${ID}`,
  `int_${ID}`,
  `bpl_${ID}`,
  `mfl_${ID}`,
] as const;
const OPERATOR = "rol_00000000000000000000000002";

const ORGANISATION = {
  id: ORG,
  name: "acme",
  budget: { cpuMillis: 1000, memoryMiB: null, diskMiB: 5 },
  recipePolicy: { recipesOnly: true, allowedRecipeIds: null },
  revision: 3,
};

const SETTINGS = {
  logLevel: "info",
  systemBackupS3: {
    endpoint: "https://s3.test",
    region: "eu",
    bucket: "old",
    prefix: "p",
    accessKeyId: "AKIA",
  },
  revision: 4,
};

/** What the node holds, by path; every change is answered with `{}`. */
const HELD: Readonly<Record<string, unknown>> = {
  [`/api/units/${UNIT}`]: { cursor: CURSOR, unit: unitJson(5) },
  [`/api/orgs/${ORG}`]: { cursor: CURSOR, organisation: ORGANISATION },
  [`/api/orgs/${ORG}/roles`]: {
    cursor: CURSOR,
    roles: [
      { id: "rol_other", name: "x", permissions: [], revision: 1 },
      { id: ROLE, name: "ops", permissions: ["console.read"], revision: 9 },
    ],
  },
  [`/api/orgs/${ORG}/integrations`]: { integrations: [{ id: INTEGRATION, revision: 6 }] },
  [`/api/orgs/${ORG}/backup-policies`]: { policies: [{ id: POLICY, revision: 2 }] },
  [`/api/units/${UNIT}/key-patches`]: { patches: [{ target: "a.ini", revision: 8 }] },
  [`/api/units/${UNIT}/managed-files`]: {
    files: [{ id: FILE, target: "/etc/a", content: "one\ntwo\n", revision: 7 }],
  },
  "/api/system/settings": SETTINGS,
  "/api/system/starts": { maxConcurrentStarts: 4, readyTimeoutSeconds: 60, revision: 1 },
  [`/api/resources/${ROLE}/parent`]: { parentId: ORG },
  [`/api/resources/${INTEGRATION}/parent`]: { parentId: ORG },
  [`/api/resources/${POLICY}/parent`]: { parentId: ORG },
  [`/api/resources/${DOMAIN}/parent`]: { parentId: UNIT },
  [`/api/resources/${PORT}/parent`]: { parentId: UNIT },
  [`/api/resources/${FILE}/parent`]: { parentId: UNIT },
};

const holding = (change: Answer = { status: 200, json: {} }) =>
  node(({ method, path }) => {
    if (method !== "GET") return change;
    const json = HELD[path];
    return json === undefined ? undefined : { status: 200, json };
  });

const run = (line: string, fake = holding(), stdin = "") =>
  alloco(line.split(" "), fake, { stdin });

/** A command, the change it sends and its body. */
const CHANGES: ReadonlyArray<readonly [string, string, unknown]> = [
  // Units of a size, a limit and a duration; what the flags leave out is what it was.
  [
    `org create --name acme --cpu 1.5 --memory 2G --disk unlimited`,
    `POST /api/orgs`,
    { name: "acme", budget: { cpuMillis: 1500, memoryMiB: 2048, diskMiB: null } },
  ],
  [
    `org budget ${ORG} --memory 512M`,
    `PUT /api/orgs/${ORG}/budget`,
    { cpuMillis: 1000, memoryMiB: 512, diskMiB: 5, revision: 3 },
  ],
  [
    `system starts set --ready-timeout 10m`,
    `PUT /api/system/starts`,
    { maxConcurrentStarts: 4, readyTimeoutSeconds: 600, revision: 1 },
  ],
  [
    `unit edit ${UNIT} --cpu 500m --image nginx:1`,
    `PATCH /api/units/${UNIT}`,
    {
      process: { image: "nginx:1" },
      limits: { cpuMillis: 500, memoryMiB: 1024, pidsLimit: 512 },
      revision: 5,
    },
  ],
  // A revision given is the one sent.
  [`org rename ${ORG} new --revision 2`, `PATCH /api/orgs/${ORG}`, { name: "new", revision: 2 }],
  // `none`, `all` and switches.
  [
    `org recipe-policy ${ORG} --allow none`,
    `PUT /api/orgs/${ORG}/recipe-policy`,
    { recipesOnly: true, allowedRecipeIds: [], revision: 3 },
  ],
  [
    `org recipe-policy ${ORG} --no-recipes-only --allow all`,
    `PUT /api/orgs/${ORG}/recipe-policy`,
    { recipesOnly: false, allowedRecipeIds: null, revision: 3 },
  ],
  [
    `port edit ${PORT} --host-port none`,
    `PATCH /api/units/${UNIT}/ports/${PORT}`,
    { hostPort: null },
  ],
  [
    `port add 8080 --unit ${UNIT} --http`,
    `POST /api/units/${UNIT}/ports`,
    { containerPort: 8080, protocol: "tcp", http: true },
  ],
  // Places, and roles by name.
  [
    `member grant ${PERSON} Operator --project ${PROJECT}`,
    `POST /api/memberships`,
    { personId: PERSON, roleId: OPERATOR, scope: `project:${PROJECT}` },
  ],
  [
    `invite create operator --node --also ${UNIT}`,
    `POST /api/invites`,
    { scope: "node", additionalScopes: [`unit:${UNIT}`], roleId: OPERATOR },
  ],
  // The parent an ID's route needs, or the node's own route.
  [
    `role update ${ROLE} --name new`,
    `PATCH /api/orgs/${ORG}/roles/${ROLE}`,
    { name: "new", permissions: ["console.read"], revision: 9 },
  ],
  [
    `role duplicate ${ROLE} --node --name b`,
    `POST /api/node/roles/${ROLE}/duplicate`,
    { name: "b" },
  ],
  [
    `integration update ${INTEGRATION} --ping-user none`,
    `PATCH /api/orgs/${ORG}/integrations/${INTEGRATION}`,
    { discord: { pingUsers: [] }, revision: 6 },
  ],
  // One kind of several, said by its own flags or by name.
  [
    `backup policy create --org ${ORG} --name n --daily 7 --integration ${INTEGRATION} --bucket b --region r --prefix p`,
    `POST /api/orgs/${ORG}/backup-policies`,
    {
      name: "n",
      tiers: { daily: 7 },
      destination: {
        kind: "s3",
        integrationId: INTEGRATION,
        bucket: "b",
        region: "r",
        prefix: "p",
      },
    },
  ],
  [
    `backup policy update ${POLICY} --destination local`,
    `PATCH /api/backup-policies/${POLICY}`,
    { destination: { kind: "local" }, revision: 2 },
  ],
  // A struct changed in part, or cleared.
  [
    `system backups offsite set --bucket new`,
    `PATCH /api/system/settings`,
    { systemBackupS3: { ...SETTINGS.systemBackupS3, bucket: "new" }, revision: 4 },
  ],
  [
    `system backups offsite set --endpoint none`,
    `PATCH /api/system/settings`,
    { systemBackupS3: null, revision: 4 },
  ],
  [
    `domain claim a.test --unit ${UNIT} --port ${PORT} --redirect https://b.test --route /api/*=${PORT}:strip`,
    `POST /api/units/${UNIT}/domains`,
    {
      hostname: "a.test",
      portId: PORT,
      redirect: { to: "https://b.test", status: 308, preservePath: true },
      routes: [{ path: "/api/*", portId: PORT, stripPrefix: true }],
    },
  ],
  [
    `domain update ${DOMAIN} --redirect none --primary`,
    `PATCH /api/units/${UNIT}/domains/${DOMAIN}`,
    { redirect: null, primary: true },
  ],
  [
    `domain update ${DOMAIN} --redirect https://b.test --redirect-status 301`,
    `PATCH /api/units/${UNIT}/domains/${DOMAIN}`,
    { redirect: { to: "https://b.test", status: 301, preservePath: true } },
  ],
  // Values with a spelling of their own.
  [
    `build create --project ${PROJECT} --repository https://git.test/a.git --ref main --arg A=1=2 --arg B=`,
    `POST /api/projects/${PROJECT}/builds`,
    {
      repository: "https://git.test/a.git",
      ref: "main",
      args: { A: { value: "1=2" }, B: { value: "" } },
    },
  ],
  [
    `key-patch set new.ini --unit ${UNIT} --format ini --entry a=1 --entry b=true --entry c=1x`,
    `PUT /api/units/${UNIT}/key-patches`,
    {
      target: "new.ini",
      format: "ini",
      entries: [
        { key: "a", value: 1 },
        { key: "b", value: true },
        { key: "c", value: "1x" },
      ],
      revision: null,
    },
  ],
  [
    `key-patch delete a.ini --unit ${UNIT}`,
    `DELETE /api/units/${UNIT}/key-patches?target=a.ini&revision=8`,
    undefined,
  ],
  [
    `token mint --name a --grant project:${PROJECT}=operator --grant power.control:${UNIT} --expires-at never`,
    `POST /api/me/tokens`,
    {
      name: "a",
      grants: [
        { scope: `project:${PROJECT}`, roleId: OPERATOR },
        { scope: `unit:${UNIT}`, permission: "power.control" },
      ],
      expiresAt: null,
    },
  ],
  [
    `file compress ${UNIT} /b.zip /a /c`,
    `POST /api/units/${UNIT}/files/compress`,
    { sources: ["/a", "/c"], archive: "/b.zip", replace: false },
  ],
  [
    `volume delete vol_${ID} --delete-backups`,
    `DELETE /api/volumes/vol_${ID}?deleteBackups=true`,
    undefined,
  ],
];

describe("commands of the table", () => {
  it.effect.each(CHANGES)("%s", ([line, request, body]) =>
    Effect.gen(function* () {
      const ran = yield* run(line);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const [change, ...others] = ran.sent.filter(({ method }) => method !== "GET");
      assert.strictEqual(`${change?.method} ${change?.path}`, request);
      assert.deepStrictEqual(change?.body, body);
      assert.lengthOf(others, 0);
    }),
  );

  it.effect.each([
    [`unit get web`, "unit: expected an ID like unt_k7m4t9"],
    [`unit edit ${UNIT}`, "name what to change: --cpu or --memory or --image or --build"],
    [`unit edit ${UNIT} --cpu fast`, "cpu: expected cores (2, 0.5) or millicores (500m)"],
    [`org create --name a --cpu 1 --memory 2`, "memory: expected a size such as 512M or 2G"],
    [`org create --cpu 1 --memory 2G --disk 2G`, "pass --name"],
    [`role list`, "pass one of --org or --node"],
    [`role list --org ${ORG} --node`, "pass one of --org or --node"],
    [`member list`, "pass --org or --project or --unit or --node"],
    [`member list --org ${ORG} --node`, "pass only one of --org or --project or --unit or --node"],
    [`token mint --name a --expires-at 2030`, "--expires-at: expected 30d"],
    [
      `token mint --name a --grant project:x=viewer --expires-at 1d`,
      "--grant: expected SCOPE=ROLE",
    ],
  ] as const)("%s is refused before anything is sent", ([line, message]) =>
    Effect.gen(function* () {
      const ran = yield* run(line);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), `error: ${message}`);
      assert.lengthOf(ran.sent, 0);
    }),
  );

  it.effect("lists open alerts unless told otherwise", () =>
    Effect.gen(function* () {
      const listing = node(() => ({ status: 200, json: { cursor: CURSOR, alerts: [] } }));
      yield* alloco(["alert", "list"], listing);
      yield* alloco(["alert", "list", "--state", "resolved"], listing);
      assert.deepStrictEqual(
        listing.sent.map(({ path }) => path),
        ["/api/alerts?state=open", "/api/alerts?state=resolved"],
      );
    }),
  );

  it.effect("takes the project of a list as its argument or its flag, and prints a table", () =>
    Effect.gen(function* () {
      const listing = () =>
        node(({ path }) =>
          path === `/api/projects/${PROJECT}/units`
            ? { status: 200, json: { cursor: CURSOR, units: [unitJson(5)] } }
            : undefined,
        );
      const typed = yield* run(`unit list ${PROJECT}`, listing());
      const flagged = yield* run(`unit list --project ${PROJECT}`, listing());
      assert.deepStrictEqual(typed.out, flagged.out);
      assert.deepStrictEqual(
        typed.out.map((line) => line.split(/ {2,}/u)),
        [
          ["UNIT", "NAME", "KIND", "STATE", "READY", "CPU", "MEMORY"],
          [UNIT, "web", "app", "-", "no", "1000m", "1 GiB"],
        ],
      );
      const json = yield* run(`unit list ${PROJECT} --json`, listing());
      const printed = yield* parsed(json.out[0]);
      assert.deepStrictEqual(printed, { cursor: CURSOR, units: [unitJson(5)] });
    }),
  );

  it.effect("sends a JSON file with its flags over it, and refuses a file that is no JSON", () =>
    Effect.gen(function* () {
      const file = `{"name":"api","process":{"cmd":["a"]}}`;
      const ran = yield* run(`unit edit ${UNIT} - --image b:1`, holding(), file);
      assert.deepStrictEqual(ran.sent.find(({ method }) => method === "PATCH")?.body, {
        name: "api",
        process: { cmd: ["a"], image: "b:1" },
        revision: 5,
      });
      const created = yield* run(`unit create --project ${PROJECT} -`, holding(), file);
      const given = yield* parsed(file);
      assert.deepStrictEqual(created.sent[0]?.body, given);
      const broken = yield* run(`unit create --project ${PROJECT} -`, holding(), "{");
      assert.strictEqual(broken.code, EXIT.invalid);
      assert.lengthOf(broken.sent, 0);
    }),
  );

  it.effect("shows a created server as it is once its operation ended", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "POST") {
          return { status: 202, json: { unit: unitJson(1), operationId: OPERATION } };
        }
        if (path.startsWith("/api/operations/")) return operationAt(OPERATION, "done");
        return { status: 200, json: { cursor: CURSOR, unit: unitJson(2) } };
      });
      const ran = yield* run(`unit create --project ${PROJECT} - --json`, fake, "{}");
      const printed = yield* parsed(ran.out[0]);
      assert.deepInclude(printed, { unit: unitJson(2), operationId: OPERATION });
    }),
  );

  it.effect.each([
    [`port remove ${PORT}`, `ports. Run: alloco unit restart ${UNIT}`],
    [`variable delete A --unit ${UNIT}`, `ports. Run: alloco unit restart ${UNIT}`],
    [`variable delete A --project ${PROJECT}`, `ports. Run: alloco unit restart ${UNIT}`],
    [`system settings set --log-level debug`, "otlpEndpoint. Run: alloco system restart"],
  ] as const)("%s tells a person what it saved for the next start", ([line, said]) =>
    Effect.gen(function* () {
      const config = { pendingRestart: true, pendingRestartReasons: ["ports"] };
      const unit = { ...unitJson(5), config };
      const settings = {
        ...SETTINGS,
        pendingRestart: ["otlpEndpoint"],
        restart: { supported: true, unsupportedReason: null },
      };
      const variables = [
        {
          id: `var_${ID}`,
          key: "A",
          kind: "value",
          value: "1",
          revision: 1,
          createdAt: "2026-12-06T12:00:00.000Z",
        },
      ];
      const pending = (read: Partial<Answer> = {}) =>
        node(({ method, path }) => {
          if (path === "/api/system/settings") return { status: 200, json: settings };
          if (path.endsWith("/variables")) {
            return { status: 200, json: method === "GET" ? { cursor: CURSOR, variables } : [] };
          }
          if (path.endsWith("/parent")) return { status: 200, json: { parentId: UNIT } };
          if (method === "DELETE") return { status: 204 };
          return { status: 200, json: { unit, units: [unit] }, ...read };
        });
      const seen = (flags: string, fake = pending()) =>
        Effect.provideService(run(`${line}${flags}`, fake), InteractiveErr, true);
      const ran = yield* seen("");
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.err, [`note: saved, but waiting for a restart: ${said}`]);
      const quiet = [
        yield* seen(" --json"),
        yield* seen(" --no-wait"),
        yield* run(line, pending()),
      ];
      for (const { code, err } of quiet) assert.deepStrictEqual([code, err], [EXIT.ok, []]);
      const unread = yield* seen("", pending({ status: 500 }));
      assert.strictEqual(unread.code, EXIT.ok, "a change that was made is no failure");
    }),
  );

  it.live("ends well when the node is slow to say what a saved change waits for", () =>
    Effect.gen(function* () {
      const slow = node(({ method, path }) => {
        if (path.endsWith("/parent")) return { status: 200, json: { parentId: UNIT } };
        return method === "DELETE" ? { status: 204 } : { status: 200, json: {}, delay: "1 minute" };
      });
      const line = `port remove ${PORT} --timeout 1s`;
      const ran = yield* Effect.provideService(run(line, slow), InteractiveErr, true);
      assert.deepStrictEqual([ran.code, ran.out, ran.err], [EXIT.ok, ["done"], []]);
      assert.strictEqual(slow.sent.at(-1)?.path, `/api/units/${UNIT}`, "it did ask");
    }),
  );

  it.effect("notes what an edited server waits for from the answer alone", () =>
    Effect.gen(function* () {
      const config = { pendingRestart: true, pendingRestartReasons: ["process"] };
      const unit = { ...unitJson(5), config };
      const fake = node(() => ({ status: 200, json: { unit, operationId: null } }));
      const line = `unit edit ${UNIT} --image b:1`;
      const ran = yield* Effect.provideService(run(line, fake), InteractiveErr, true);
      assert.include(ran.err[0], "waiting for a restart: process");
      assert.strictEqual(fake.sent.at(-1)?.method, "PATCH");
    }),
  );

  it.effect("prints one text as it is, and one item of a list by its ID", () =>
    Effect.gen(function* () {
      const shown = yield* run(`managed-file show ${FILE}`);
      assert.deepStrictEqual(shown.out, ["one\ntwo"], shown.err.join());
      const gone = yield* run(
        `token show tok_${ID}`,
        node(() => ({ status: 200, json: { tokens: [] } })),
      );
      assert.strictEqual(gone.code, EXIT.invalid);
      const revealed = yield* run(
        `variable reveal KEY --unit ${UNIT}`,
        node(() => ({ status: 200, json: { value: "s3cret" } })),
      );
      assert.deepStrictEqual(revealed.out, ["s3cret"]);
    }),
  );

  it.effect("says a deletion with no answer is done, naming what it deleted under --json", () =>
    Effect.gen(function* () {
      const gone = { status: 204 };
      const ran = yield* run(`port remove ${PORT}`, holding(gone));
      assert.deepStrictEqual(ran.out, ["done"]);
      const json = yield* run(`port remove ${PORT} --json`, holding(gone));
      const printed = yield* parsed(json.out[0]);
      assert.deepStrictEqual(printed, { ok: true, portId: PORT, unitId: UNIT });
    }),
  );
});
