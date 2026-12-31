import { Access, Catalog, Gateway, Ids, Runtime, Sources } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Component, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { TestNode } from "../../api/TestNode.ts";
import { followsEvents, PanelLive } from "../../api/TestPanel.ts";
import { fleetUnitOf, unitWith } from "../../api/TestUnits.ts";
import { backupsOpsAlertsHistoryLayer } from "../../shell/feedLayer.ts";
import { Toaster } from "../../ui/toasts.ts";
import { Viewport } from "../../ui/Viewport.ts";

const AT = DateTime.makeUnsafe("2026-12-01T12:00:00Z");

const testProcess: Catalog.UnitProcess = {
  image: "ghcr.io/acme/web:1",
  buildId: null,
  imageDigest: `sha256:${"a".repeat(64)}`,
  user: null,
  runsAs: { uid: 10_000, gid: 10_000 },
  entrypoint: null,
  cmd: ["serve", "--port 80"],
  workingDir: null,
  console: false,
  stopGraceSeconds: null,
  tmpfs: [],
  capAdd: [],
  shmSizeBytes: null,
  readiness: { type: "running" },
};

export const testConfig: Catalog.UnitConfig = {
  process: testProcess,
  pinnedRecipeRevisionId: null,
  mounts: [],
  pendingRestart: false,
  pendingRestartReasons: [],
  restartNotes: [],
  rollback: null,
};

export const configuredUnit = (rest: Partial<Catalog.Unit> = {}) =>
  unitWith({ kind: "app", config: testConfig, ...rest });

export const testProject: Catalog.Project = {
  id: Ids.ProjectId.make("prj_3rjwbb"),
  organisationId: Ids.OrgId.make("org_3rjwbb"),
  name: "games",
  look: null,
  subnet: "10.0.0.0/24",
  revision: 1,
  createdAt: AT,
};

const UNIT = `/api/units/${configuredUnit().id}`;
const PROJECT = `/api/projects/${testProject.id}`;

export const unitPath = (rest = "") => `${UNIT}${rest}`;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const replyWith = <A, I>(schema: Schema.Codec<A, I>, value: A, status = 200) =>
  Schema.encodeEffect(schema)(value).pipe(
    Effect.flatMap(encodeJson),
    Effect.map((body) => ({ status, body })),
    Effect.orDie,
  );

export const replyJson = (value: unknown, status = 200) =>
  encodeJson(value).pipe(
    Effect.map((body) => ({ status, body })),
    Effect.orDie,
  );

const decodeSent = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** What was sent with each request of this name, read back from its JSON. */
export const sentWith = (request: string) =>
  Effect.flatMap(TestNode, ({ bodiesOf }) =>
    Effect.flatMap(bodiesOf(request), (bodies) =>
      Effect.forEach(bodies, (body) => decodeSent(body), { concurrency: 1 }),
    ),
  );

/** How often this request was made. */
export const timesAsked = (request: string) =>
  Effect.flatMap(TestNode, ({ asked }) =>
    Effect.map(asked, (all) => all.filter((each) => each === request).length),
  );

export const allowEverything = replyJson({
  cursor: "boot:1",
  decisions: Array.from({ length: 24 }, () => ({
    status: "allow",
    reason: null,
    missing: [],
    extendUrl: null,
  })),
});

export const testSource = (rest: Partial<Sources.UnitSourceView> = {}): Sources.UnitSourceView => ({
  source: { kind: "image", image: testProcess.image },
  current: {
    image: testProcess.image,
    imageDigest: testProcess.imageDigest,
    buildId: null,
    ref: null,
    commit: null,
    deployedAt: AT,
  },
  running: null,
  previous: null,
  deploy: null,
  ...rest,
});

export const serveSource = Effect.fn("serveSource")(function* (source: Sources.UnitSourceView) {
  const { answer } = yield* TestNode;
  yield* answer(
    `GET ${UNIT}/source`,
    replyWith(Sources.UnitSourceSnapshot, { cursor: "boot:1", source }),
  );
});

export const serveUnit = Effect.fn("serveUnit")(function* (unit: Catalog.Unit) {
  const { answer } = yield* TestNode;
  yield* answer(`GET ${UNIT}`, replyWith(Catalog.UnitSnapshot, { cursor: "boot:1", unit }));
  yield* answer(
    `GET ${PROJECT}/units`,
    replyWith(Catalog.UnitList, { cursor: "boot:1", units: [unit] }),
  );
  yield* answer(
    `GET ${PROJECT}`,
    replyWith(Catalog.ProjectSnapshot, { cursor: "boot:1", project: testProject }),
  );
  yield* answer("POST /api/checks", allowEverything);
  yield* serveSource(testSource());
});

export const testPort = (rest: Partial<Catalog.UnitPort> = {}): Catalog.UnitPort => ({
  id: Ids.PortId.make("prt_3rjwbb"),
  unitId: configuredUnit().id,
  containerPort: 80,
  protocol: "tcp",
  http: false,
  hostPort: null,
  createdAt: AT,
  ...rest,
});

const DOMAIN = {
  id: Ids.DomainClaimId.make("dom_3rjwbb"),
  unitId: testPort().unitId,
  portId: testPort().id,
  primary: true,
  createdAt: AT,
  updatedAt: AT,
};

export const testDirectDomain = (
  rest: Partial<Gateway.DirectDomain> = {},
): Gateway.DirectDomain => ({
  ...DOMAIN,
  hostname: "play.example.org",
  kind: "direct",
  dnsIntegrationId: Ids.IntegrationId.make("int_3rjwbb"),
  dns: { state: "synced", detail: null },
  ...rest,
});

export const testHttpDomain = (rest: Partial<Gateway.HttpDomain> = {}): Gateway.HttpDomain => ({
  ...DOMAIN,
  hostname: "map.example.org",
  kind: "http",
  acmeState: "waiting_for_dns",
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.map.example.org",
    value: "alloco-verify=abc",
    verifiedAt: null,
    method: null,
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: { state: "pending", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: null,
  ...rest,
});

export const testCloudflare: Gateway.Integration = {
  id: Ids.IntegrationId.make("int_3rjwbb"),
  organisationId: testProject.organisationId,
  name: "Acme DNS",
  kind: "cloudflare",
  address: "example.org",
  accessKeyId: null,
  username: null,
  hasCredential: true,
  discord: null,
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
};

const testOrganisation: Access.Organisation = {
  id: testProject.organisationId,
  name: "Acme",
  budget: Access.UNLIMITED_BUDGET,
  recipePolicy: Access.OPEN_RECIPE_POLICY,
  portRanges: [
    {
      id: Ids.PortRangeId.make("rng_3rjwbb"),
      organisationId: testProject.organisationId,
      fromPort: 30_000,
      toPort: 30_010,
    },
  ],
  revision: 1,
  createdAt: AT,
};

export const testVolume = (rest: Partial<Runtime.Volume> = {}): Runtime.Volume => ({
  id: Ids.VolumeId.make("vol_3rjwbb"),
  projectId: testProject.id,
  name: "world",
  capBytes: 10 * 1024 ** 3,
  ownerUid: null,
  ownerGid: null,
  shareGroupGid: null,
  backupPolicyId: null,
  backupsSkipped: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [],
  revision: 5,
  createdAt: AT,
  ...rest,
});

export const testMount = (rest: Partial<Catalog.UnitMount> = {}): Catalog.UnitMount => ({
  volumeId: testVolume().id,
  volumeName: "world",
  target: "/data",
  readOnly: false,
  ...rest,
});

const ORGANISATION = `/api/orgs/${testOrganisation.id}`;

export const serveNetwork = Effect.fn("serveNetwork")(function* (
  unit: Catalog.Unit,
  network: {
    readonly ports: ReadonlyArray<Catalog.UnitPort>;
    readonly domains: ReadonlyArray<Gateway.Domain>;
  },
) {
  const { answer } = yield* TestNode;
  yield* serveUnit(unit);
  yield* answer(
    `GET ${UNIT}/ports`,
    replyWith(Catalog.PortList, { cursor: "boot:1", ports: network.ports }),
  );
  yield* answer(
    `GET ${PROJECT}/ports`,
    replyWith(Catalog.PortList, { cursor: "boot:1", ports: network.ports }),
  );
  yield* answer(
    `GET ${UNIT}/domains`,
    replyWith(Gateway.DomainList, {
      cursor: "boot:1",
      domains: network.domains,
      routedPortIds: [],
    }),
  );
  yield* answer(
    `GET ${ORGANISATION}`,
    replyWith(Access.OrganisationSnapshot, {
      cursor: "boot:1",
      organisation: testOrganisation,
    }),
  );
  yield* answer(
    `GET ${ORGANISATION}/fleet`,
    replyWith(Catalog.Fleet, {
      cursor: "boot:1",
      canCreateProject: true,
      projects: [
        {
          project: testProject,
          canCreate: true,
          canCustomize: true,
          canDelete: true,
          units: [fleetUnitOf(unit)],
        },
      ],
    }),
  );
  yield* answer(
    `GET ${ORGANISATION}/projects`,
    replyWith(Catalog.ProjectList, { cursor: "boot:1", projects: [testProject] }),
  );
  yield* answer(
    `GET ${ORGANISATION}/integrations`,
    replyWith(Gateway.IntegrationList, { cursor: "boot:1", integrations: [testCloudflare] }),
  );
  yield* answer(
    `GET ${ORGANISATION}/domain-verification`,
    replyWith(Gateway.OrgDomainVerification, {
      organisationId: testOrganisation.id,
      approvedDomains: [],
      zoneRecordValue: "alloco-org=abc",
      zones: [],
      revision: 0,
      updatedAt: null,
    }),
  );
  yield* answer(
    "GET /api/node",
    replyWith(Catalog.NodeIdentitySnapshot, {
      cursor: "boot:1",
      node: { name: "node", addresses: ["203.0.113.7"], version: "1.0.0", availableVersion: null },
    }),
  );
});

export const serveVolumes = Effect.fn("serveVolumes")(function* (
  unit: Catalog.Unit,
  volumes: ReadonlyArray<Runtime.Volume>,
) {
  const { answer } = yield* TestNode;
  yield* serveUnit(unit);
  yield* answer(
    `GET ${PROJECT}/volumes`,
    replyWith(Runtime.VolumeList, { cursor: "boot:1", volumes }),
  );
  yield* Effect.forEach(
    volumes,
    ({ id, capBytes }) =>
      answer(
        `GET /api/volumes/${id}/usage`,
        replyWith(Runtime.VolumeUsageSnapshot, {
          cursor: "boot:1",
          usage: {
            volumeId: id,
            bytesUsed: 4 * 1024 ** 3,
            inodesUsed: 12,
            capBytes,
            source: "quota",
          },
        }),
      ),
    { concurrency: 1, discard: true },
  );
});

export const testVariable = (rest: Partial<Catalog.Variable> = {}): Catalog.Variable => ({
  id: Ids.VariableId.make("var_3rjwbb"),
  key: "MOTD",
  kind: "value",
  value: "hello",
  revision: 2,
  createdAt: AT,
  ...rest,
});

const testRevision = (id: string, number: number, yaml: string): Catalog.RecipeRevision => ({
  id: Ids.RecipeRevisionId.make(id),
  recipeId: Ids.RecipeId.make("rcp_3rjwbb"),
  number,
  hash: `hash-${number}`,
  createdAt: AT,
  yaml,
});

export const pinnedRevision = testRevision(
  "rcv_3rjwbb",
  1,
  `slug: web
name: Web
kind: app
runtime:
  image: ghcr.io/acme/web:1
  user: { uid: 10000, gid: 10000 }
  env: { HOME: /data }
variables:
  MOTD: { description: Shown to players. }
  SLOTS: { type: integer, min: 1, max: 64 }
`,
);

export const newestRevision = testRevision(
  "rcv_4rjwbb",
  2,
  `slug: web
name: Web
kind: app
runtime:
  image: ghcr.io/acme/web:2
  user: { uid: 10000, gid: 10000 }
  env: { HOME: /data }
variables:
  MOTD: { description: Shown to players. }
  SLOTS: { type: integer, min: 1, max: 64 }
  REGION: { type: choice, options: [eu, us], required: true }
  RCON_PASSWORD: { secret: true, generate: { length: 32 } }
`,
);

export const recipeUnit = (rest: Partial<Catalog.Unit> = {}) =>
  configuredUnit({
    recipeId: pinnedRevision.recipeId,
    config: { ...testConfig, pinnedRecipeRevisionId: pinnedRevision.id },
    ...rest,
  });

export const serveVariables = Effect.fn("serveVariables")(function* (
  unit: Catalog.Unit,
  variables: {
    readonly own: ReadonlyArray<Catalog.Variable>;
    readonly inherited: ReadonlyArray<Catalog.Variable>;
    readonly builtins?: ReadonlyArray<Catalog.BuiltinVariable>;
  },
) {
  const { answer } = yield* TestNode;
  yield* serveUnit(unit);
  yield* answer(
    `GET ${UNIT}/variables`,
    replyWith(Catalog.VariableList, {
      cursor: "boot:1",
      variables: variables.own,
      builtins: variables.builtins ?? [],
    }),
  );
  yield* answer(
    `GET ${PROJECT}/variables`,
    replyWith(Catalog.VariableList, { cursor: "boot:1", variables: variables.inherited }),
  );
  yield* Effect.forEach(
    [pinnedRevision, newestRevision],
    (revision) =>
      answer(
        `GET /api/recipes/${revision.recipeId}/revisions/${revision.id}`,
        replyWith(Catalog.RecipeRevisionSnapshot, { cursor: "boot:1", revision }),
      ),
    { concurrency: 1, discard: true },
  );
});

export const testManagedFile = (rest: Partial<Runtime.ManagedFile> = {}): Runtime.ManagedFile => ({
  id: Ids.ManagedFileId.make("mfl_3rjwbb"),
  unitId: configuredUnit().id,
  target: "/data/server.properties",
  executable: false,
  content: "motd={{MOTD}}",
  bytes: 13,
  large: false,
  revision: 2,
  createdAt: AT,
  ...rest,
});

export const stageOf = <const C extends View.Children<never>>(
  draw: (h: Html.H<never>, unitId: Ids.UnitId) => C,
) =>
  Html.component({
    name: "Stage",
    props: Schema.Struct({ unitId: Ids.UnitId }),
    model: Schema.Struct({}),
    message: Schema.Never,
  })
    .make({
      init: () => ({}),
      update: ($) => $.model,
      subscriptions: () => [followsEvents],
      view: (h) =>
        Viewport(h, {
          props: { initial: "desktop" },
          view: () => Toaster(h, draw(h, h.props.unitId)),
        }),
    })
    .pipe(Component.provide(backupsOpsAlertsHistoryLayer.pipe(Layer.provideMerge(PanelLive))));

export const button = (name: string) => HtmlLocator.role("button", { name });
export const menuitem = (name: string | RegExp) => HtmlLocator.role("menuitem", { name });
export const textbox = (name: string) => HtmlLocator.role("textbox", { name });
export const dialog = HtmlLocator.role("dialog");
export const discard = HtmlLocator.role("alertdialog");
export const words = (text: string) => Locator.text(text);
export const toast = (text: string | RegExp) =>
  Locator.text(text).pipe(Locator.inside(Locator.className("toast-root")));

export const staleRevision = {
  type: "https://alloco.dev/problems/conflict",
  status: 409,
  title: "Request conflicts with the current state",
  code: "stale_revision",
  detail: "Someone changed this first.",
};
