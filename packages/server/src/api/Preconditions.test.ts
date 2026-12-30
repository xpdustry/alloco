/**
 * A change says which revision it was based on, so nobody's work is lost to a change made from an
 * older read. Every endpoint that takes a revision has a case here: someone else writes between
 * the read and the write, the write is refused and changes nothing, and it is malformed without
 * the revision. An edit that takes none says why.
 */
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { recipeYaml } from "#recipes/TestRecipes.ts";
import * as TestStore from "#store/TestStore.ts";
import * as FakeHelpers from "#units/FakeHelpers.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { operations } from "./TestContract.ts";
import {
  answers,
  asAdmin,
  makeVolume,
  MiB,
  refused,
  refusedLater,
  type Request,
  seed,
  type Send,
} from "./TestHttp.ts";

const LAST_WINS = "sets the one thing it names: the later decision wins, and nothing else reverts";
const OWN = "only its owner edits it";

/** The edits that take no revision, and why none is needed. */
const WITHOUT: Readonly<Record<string, string>> = {
  "auth.updatePin": LAST_WINS,
  "access.updateMembership": LAST_WINS,
  "access.updateToken": OWN,
  "catalog.updatePort": LAST_WINS,
  "gateway.updateDomain": LAST_WINS,
  "gateway.setPanelHostname": LAST_WINS,
  "system.updatePerson": LAST_WINS,
  "files.writeFile": "names a version, or asks to create: `FilesHandlers.test.ts` proves both",
  "files.appendUploadChunk": OWN,
};

interface Stage {
  readonly send: Send;
  readonly cookie: string;
  readonly org: string;
  readonly project: string;
  readonly unit: string;
  readonly volume: string;
}

interface Case {
  /** What the change is about, made first: where, and with what. */
  readonly make?: readonly [url: string, json: object];
  /** Where it is read, and the path to it in the answer. In a list, it is the one made. */
  readonly read: readonly [url: string, ...path: ReadonlyArray<string>];
  /** Changes it to `mine` or not, based on `revision`. */
  readonly change: (
    mine: boolean,
    revision: number | undefined,
    id: string,
  ) => Request & { readonly url: string };
  readonly code?: string;
}

const named = (mine: boolean) => (mine ? "mine" : "theirs");

const patch = (url: string, json: object) => ({ method: "PATCH", url, json }) as const;
const put = (url: string, json: object) => ({ method: "PUT", url, json }) as const;

/** An edit of the organisation, sent to `path` below it. */
const ofOrg =
  (method: "PATCH" | "PUT", path: string, json: (mine: boolean) => object) =>
  ({ org }: Stage): Case => ({
    read: [`/api/orgs/${org}`, "organisation"],
    change: (mine, revision) => ({
      method,
      url: `/api/orgs/${org}${path}`,
      json: { ...json(mine), revision },
    }),
  });

/** Settings read and written whole at `url`. */
const settings =
  (method: "PATCH" | "PUT", url: string, json: (mine: boolean) => object) => (): Case => ({
    read: [url],
    change: (mine, revision) => ({ method, url, json: { ...json(mine), revision } }),
  });

const role = (roles: string, permissions: ReadonlyArray<string>): Case => ({
  make: [roles, { name: "Helper", permissions }],
  read: [roles, "roles"],
  change: (mine, revision, id) =>
    patch(`${roles}/${id}`, { name: named(mine), permissions, revision }),
});

const variables = (url: string): Case => ({
  make: [
    url,
    { edits: [{ op: "set", key: "MOTD", kind: "value", value: "first", revision: null }] },
  ],
  read: [url, "variables"],
  change: (mine, revision) => ({
    method: "POST",
    url,
    json: { edits: [{ op: "set", key: "MOTD", kind: "value", value: named(mine), revision }] },
  }),
});

const managedFile = (stage: Stage, target: string): Case => {
  const files = `${stage.unit}/managed-files`;
  return {
    make: [files, { target, content: "read" }],
    read: [files, "files"],
    change: (mine, revision, id) => patch(`${files}/${id}`, { content: named(mine), revision }),
  };
};

const PATCHED = "/data/server.properties";
const keyPatch = (stage: Stage): Case => {
  const url = `${stage.unit}/key-patches`;
  const entries = (value: string) => [{ key: "motd", value }];
  return {
    read: [url, "patches"],
    change: (mine, revision) =>
      put(url, { target: PATCHED, format: "properties", entries: entries(named(mine)), revision }),
    code: "key_patch_conflict",
  };
};

const volume = (stage: Stage): Case => ({
  read: [stage.volume, "volume"],
  change: (mine, revision) =>
    patch(`${stage.volume}/cap`, {
      // A new cap each time: one that changes nothing bumps no revision.
      capBytes: ((mine ? 200 : 100) + (revision ?? 0)) * MiB,
      revision,
    }),
});

/** `base`, whose stale change is a delete naming its revision in the query. */
const deleting = (base: Case, urlOf: (id: string) => string): Case => ({
  ...base,
  change: (mine, revision, id) =>
    mine
      ? {
          method: "DELETE",
          url: `${urlOf(id)}${revision === undefined ? "" : `revision=${revision}`}`,
        }
      : base.change(mine, revision, id),
});

const POLICY = { name: "nightly", tiers: { daily: 1 }, destination: { kind: "local" } };
const DNS = {
  name: "dns",
  kind: "cloudflare",
  address: "example.com",
  credential: "cf-token-0123456789",
};

const CASES: Readonly<Record<string, (stage: Stage) => Case>> = {
  "access.updateOrganisation": ofOrg("PATCH", "", (mine) => ({ name: named(mine) })),
  "access.setBudget": ofOrg("PUT", "/budget", (mine) => ({
    cpuMillis: mine ? 2000 : 4000,
    memoryMiB: 8192,
    diskMiB: 51_200,
  })),
  "access.setPortRanges": ofOrg("PUT", "/port-ranges", (mine) => ({
    ranges: [mine ? { fromPort: 31_000, toPort: 31_009 } : { fromPort: 30_000, toPort: 30_009 }],
  })),
  "access.setRecipePolicy": ofOrg("PUT", "/recipe-policy", (mine) => ({
    recipesOnly: !mine,
    allowedRecipeIds: null,
  })),
  "access.updateRole": ({ org }) => role(`/api/orgs/${org}/roles`, ["console.read"]),
  "access.updateNodeRole": () => role("/api/node/roles", ["node.read"]),
  "catalog.updateProject": ({ project }) => ({
    read: [project, "project"],
    change: (mine, revision) => patch(project, { name: named(mine), revision }),
  }),
  "catalog.updateUnit": ({ unit }) => ({
    read: [unit, "unit"],
    change: (mine, revision) => patch(unit, { name: named(mine), revision }),
  }),
  "catalog.editProjectVariables": ({ project }) => variables(`${project}/variables`),
  "catalog.editUnitVariables": ({ unit }) => variables(`${unit}/variables`),
  "catalog.updateRecipe": () => ({
    make: ["/api/recipes", { slug: "paper", name: "Paper", yaml: recipeYaml("one") }],
    read: ["/api/recipes", "recipes"],
    change: (mine, revision, id) =>
      patch(`/api/recipes/${id}`, { yaml: recipeYaml(named(mine)), revision }),
  }),
  "storage.updateVolumeCap": volume,
  "storage.acceptVolumeFiles": (stage) => ({
    ...volume(stage),
    change: (mine, revision, id) =>
      mine
        ? { method: "POST", url: `${stage.volume}/accept-files`, json: { revision } }
        : volume(stage).change(mine, revision, id),
  }),
  "storage.setVolumeBackupPolicy": (stage) => ({
    ...volume(stage),
    make: [`/api/orgs/${stage.org}/backup-policies`, { ...POLICY, name: "weekly" }],
    change: (mine, revision, id) =>
      mine
        ? put(`${stage.volume}/backup-policy`, { backupPolicyId: id, revision })
        : volume(stage).change(mine, revision, id),
  }),
  "storage.updateManagedFile": (stage) => managedFile(stage, "/data/updated.txt"),
  "storage.deleteManagedFile": (stage) =>
    deleting(managedFile(stage, "/data/deleted.txt"), (id) => `${stage.unit}/managed-files/${id}?`),
  "storage.setKeyPatch": keyPatch,
  "storage.deleteKeyPatch": (stage) =>
    deleting(
      keyPatch(stage),
      () => `${stage.unit}/key-patches?target=${encodeURIComponent(PATCHED)}&`,
    ),
  "backups.updateBackupPolicy": ({ org }) => ({
    make: [`/api/orgs/${org}/backup-policies`, POLICY],
    read: [`/api/orgs/${org}/backup-policies`, "policies"],
    change: (mine, revision, id) =>
      patch(`/api/backup-policies/${id}`, { tiers: { daily: mine ? 3 : 7 }, revision }),
  }),
  "gateway.updateIntegration": ({ org }) => ({
    make: [`/api/orgs/${org}/integrations`, DNS],
    read: [`/api/orgs/${org}/integrations`, "integrations"],
    change: (mine, revision, id) =>
      patch(`/api/orgs/${org}/integrations/${id}`, { name: named(mine), revision }),
  }),
  "gateway.setOrgDomainVerification": ({ org }) =>
    settings("PUT", `/api/orgs/${org}/domain-verification`, (mine) => ({
      approvedDomains: mine ? [] : ["example.com"],
    }))(),
  "gateway.updateDomainSettings": settings("PUT", "/api/node/gateway/domains", (mine) => ({
    dnsResolvers: [mine ? "8.8.4.4" : "9.9.9.9"],
  })),
  "system.updateBuildSettings": settings("PUT", "/api/system/builds", (mine) => ({
    cpuMillis: 1000,
    memoryBytes: 1024 * MiB,
    diskBytes: 2048 * MiB,
    timeoutMinutes: mine ? 20 : 10,
  })),
  "system.updateStartSettings": settings("PUT", "/api/system/starts", (mine) => ({
    maxConcurrentStarts: mine ? 8 : 2,
    readyTimeoutSeconds: 60,
  })),
  "system.updateDockerHubCredential": settings(
    "PUT",
    "/api/system/registry/docker-hub",
    (mine) => ({
      username: named(mine),
      credential: "token",
    }),
  ),
  "system.updateNodeSettings": settings("PATCH", "/api/system/settings", (mine) => ({
    keepSystemBackups: mine ? 9 : 3,
  })),
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** What `path` leads to in `json`: in a list, the item with `id`, or the only one. */
const at = (json: unknown, path: ReadonlyArray<string>, id: string) => {
  const found = path.reduce((inner, key) => (isRecord(inner) ? inner[key] : undefined), json);
  const one = Array.isArray(found)
    ? (found.find((item: unknown) => isRecord(item) && item["id"] === id) ?? found[0])
    : found;
  return isRecord(one) ? one : {};
};

/** Every helper container succeeds, but an extraction not asked to replace what is there. */
const helpers: TestLifecycle.Helpers = (body) =>
  Effect.succeed(
    Option.getOrElse(FakeHelpers.refusesReplacing(body), () => ({ exitCode: 0, logs: "" })),
  );

const staged = Effect.fn("Preconditions.staged")(function* (world: TestLifecycle.World) {
  const { send, cookie } = yield* asAdmin;
  const { project, first } = yield* seed(send, cookie, world.org);
  const data = yield* makeVolume(send, cookie, project.id, "data");
  yield* TestLifecycle.prepare(world.admin, data.id);
  yield* TestLifecycle.mount(first.id, data.id, "/data");
  return {
    send,
    cookie,
    org: world.org,
    project: `/api/projects/${project.id}`,
    unit: `/api/units/${first.id}`,
    volume: `/api/volumes/${data.id}`,
  };
});

describe("what every change is based on", () => {
  it("has a case for every endpoint that takes a revision, and a reason for an edit that does not", () => {
    const takes = operations.filter(({ fields }) =>
      fields.some(({ path }) => /(?:^|\.)revision$/u.test(path)),
    );
    assert.deepStrictEqual(Object.keys(CASES).toSorted(), takes.map(({ id }) => id).toSorted());
    const edits = operations.filter(
      ({ id, method }) => ["put", "patch"].includes(method) && CASES[id] === undefined,
    );
    assert.deepStrictEqual(Object.keys(WITHOUT).toSorted(), edits.map(({ id }) => id).toSorted());
  });
});

layer(TestStore.platform, { buildPerTest: true })("a change based on what changed since", (it) => {
  /** A test on a stage where every helper container answers `helpers`. */
  const onStage =
    <A, E, R>(test: (stage: Stage) => Effect.Effect<A, E, R>) =>
    () =>
      TestLifecycle.world((world) => Effect.flatMap(staged(world), test), { helpers });

  it.effect(
    "is refused on every endpoint, as is one without its revision, changing nothing",
    onStage((stage) =>
      Effect.gen(function* () {
        const { send, cookie } = stage;
        for (const [name, caseOf] of Object.entries(CASES)) {
          const { make, read, change, code = "stale_revision" } = caseOf(stage);
          const [url, ...path] = read;
          const made = make === undefined ? undefined : yield* send.post(make[0], cookie, make[1]);
          const id = String(isRecord(made?.json) ? made.json["id"] : "");
          const now = Effect.map(send.get(url, cookie), ({ json }) => at(json, path, id));
          const sending = (mine: boolean, revision: number | undefined) => {
            const { url: to, ...request } = change(mine, revision, id);
            return send(to, { ...request, cookie });
          };

          const before = Number((yield* now)["revision"]);
          const theirs = yield* sending(false, before);
          assert.isBelow(theirs.status, 300, name);
          const kept = yield* now;
          const stale = yield* sending(true, before);
          assert.deepInclude(stale.json, { status: 409, code }, name);
          const unsaid = yield* sending(true, undefined);
          assert.strictEqual(unsaid.status, 400, `${name} without its revision`);
          const after = yield* now;
          assert.deepStrictEqual(after, kept, name);
        }
      }),
    ),
  );

  it.effect(
    "never repeats a revision for a variable removed and set again",
    onStage(({ send, cookie, unit }) =>
      Effect.gen(function* () {
        const url = `${unit}/variables`;
        const edit = (json: object) =>
          answers(send.post(url, cookie, { edits: [{ key: "MOTD", ...json }] }), 200);
        const set = { op: "set", kind: "value", value: "hi", revision: null };
        const revision = Effect.map(
          send.get(url, cookie),
          ({ json }) => at(json, ["variables"], "")["revision"],
        );
        yield* edit(set);
        const first = yield* revision;
        yield* refused(send.post(url, cookie, { edits: [{ key: "MOTD", ...set }] }), 409);
        yield* edit({ op: "remove", revision: first });
        yield* edit(set);
        const again = yield* revision;
        assert.notStrictEqual(again, first);
      }),
    ),
  );

  it.effect(
    "never extracts or packs over what is there unless asked to",
    onStage(({ send, cookie, unit }) =>
      Effect.gen(function* () {
        const content = (path: string) => `${unit}/files/content?path=${path}`;
        for (const path of ["/data/server.properties", "/data/world.tar.gz"]) {
          const bytes = new TextEncoder().encode("theirs");
          const headers = { "if-match": "*" };
          yield* answers(send(content(path), { method: "PUT", cookie, bytes, headers }), 200);
        }
        const archive = "/data/world.tar.gz";
        for (const [action, json, target] of [
          ["extract", { archive, into: "/data" }, "/data/server.properties"],
          ["compress", { archive, sources: ["/data/server.properties"] }, archive],
        ] as const) {
          const post = (body: object) => send.post(`${unit}/files/${action}`, cookie, body);
          yield* answers(post(json), 400);
          // Found by looking at once, or by the helper as the operation runs.
          const sent = yield* post({ ...json, replace: false });
          const answered = Effect.succeed(sent);
          const refusal = yield* sent.status === 202
            ? refusedLater(send, cookie, answered)
            : refused(answered, 409);
          assert.deepInclude(refusal, { code: "already_exists" }, action);
          const kept = yield* send.get(content(target), cookie);
          assert.strictEqual(new TextDecoder().decode(kept.bytes), "theirs", action);
        }
      }),
    ),
  );
});
