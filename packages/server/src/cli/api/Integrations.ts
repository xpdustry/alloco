import { Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Parents from "./Parents.ts";
import * as Render from "./Render.ts";

const integrationRow = (integration: Gateway.Integration) => [
  integration.id,
  integration.name,
  integration.kind,
  integration.address,
  Render.orDash(integration.accessKeyId ?? integration.username),
  integration.hasCredential ? "set" : "-",
];

const HEADERS = ["INTEGRATION", "NAME", "KIND", "ADDRESS", "ACCESS KEY/USER", "CREDENTIAL"];

const showIntegrations = Render.answer(Gateway.IntegrationList, (list) =>
  Render.table(HEADERS, Arr.map(list.integrations, integrationRow)),
);
const showIntegration = Render.answer(Gateway.Integration, (integration) =>
  Render.table(HEADERS, [integrationRow(integration)]),
);

const integrationId = Args.argument("integration", Ids.IntegrationId, "Integration ID (int_...)");

const Address = Gateway.IntegrationCreate.fields.address;
const AccessKeyId = Gateway.IntegrationCreate.fields.accessKeyId.schema;
const Username = Gateway.IntegrationCreate.fields.username.schema;

const ADDRESS =
  "cloudflare: the zone its token edits; git: https://host[/path] its repositories lie under; s3: the endpoint origin; registry: its host[:port], docker.io for Docker Hub";

const credential = Input.secretFlags(
  "credential",
  "the credential (API token, Git token, S3 secret access key, or registry password or token)",
);

const integrationList = Command.make("list", { org: Args.orgFlag }, ({ org }) =>
  Calls.read((api) => api.gateway.listIntegrations({ params: { orgId: org } }), showIntegrations),
).pipe(Command.withDescription("List an organisation's integrations; credentials never show"));

const integrationCreate = Command.make(
  "create",
  {
    org: Args.orgFlag,
    name: Args.name("Integration name"),
    kind: Flag.Literals("kind", Gateway.IntegrationKind.literals).pipe(
      Flag.withDescription(
        "cloudflare (DNS certificates), git (private builds), s3 (backups), or registry (private images)",
      ),
    ),
    address: Args.flag("address", Address, ADDRESS),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    username: Args.flag("username", Username, "Registry username (registry only)").pipe(
      Flag.optional,
    ),
    ...credential,
  },
  ({ org, name, kind, address, accessKeyId, username, file, env }) =>
    Effect.gen(function* () {
      const secret = yield* Input.requiredSecret("credential", { file, env });
      const created = yield* Calls.send((api) =>
        api.gateway.createIntegration({
          params: { orgId: org },
          payload: {
            name,
            kind,
            address,
            ...Args.some("accessKeyId", accessKeyId),
            ...Args.some("username", username),
            credential: Redacted.value(secret),
          },
        }),
      );
      yield* showIntegration(created);
    }),
).pipe(
  Command.withDescription(
    "Connect an organisation to Cloudflare, a Git host, S3, or an image registry",
  ),
);

const listedRevision = (api: Client.V1, org: Ids.OrgId, integration: Ids.IntegrationId) =>
  api.gateway.listIntegrations({ params: { orgId: org } }).pipe(
    Effect.flatMap((list) =>
      Option.match(
        Arr.findFirst(list.integrations, (one) => one.id === integration),
        {
          onNone: () => stop(EXIT.notFound, `error: no integration ${integration} in ${org}`),
          onSome: (found) => Effect.succeed(found.revision),
        },
      ),
    ),
  );

/** The integration's organisation, and the revision a change to it is based on. */
const basis = Effect.fn("Integrations.basis")(function* (
  api: Client.V1,
  integration: Ids.IntegrationId,
  revision: Option.Option<number>,
) {
  const orgId = yield* Parents.orgOf(api, integration);
  const based = Option.isSome(revision)
    ? revision.value
    : yield* listedRevision(api, orgId, integration);
  return { orgId, based };
});

const integrationUpdate = Command.make(
  "update",
  {
    integration: integrationId,
    name: Args.name("New integration name").pipe(Flag.optional),
    address: Args.flag("address", Address, ADDRESS).pipe(Flag.optional),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "New S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    username: Args.flag("username", Username, "New registry username (registry only)").pipe(
      Flag.optional,
    ),
    ...credential,
    revision: Args.revision,
  },
  ({ integration, name, address, accessKeyId, username, file, env, revision }) =>
    Effect.gen(function* () {
      const secret = yield* Input.secret("credential", { file, env });
      if (
        Option.isNone(name) &&
        Option.isNone(address) &&
        Option.isNone(accessKeyId) &&
        Option.isNone(username) &&
        Option.isNone(secret)
      ) {
        return yield* usage(
          "pass --name, --address, --access-key-id, --username, --credential-file, or --credential-env",
        );
      }
      const updated = yield* Calls.send((api) =>
        Effect.flatMap(basis(api, integration, revision), ({ orgId, based }) =>
          api.gateway.updateIntegration({
            params: { orgId, integrationId: integration },
            payload: {
              revision: based,
              ...Args.some("name", name),
              ...Args.some("address", address),
              ...Args.some("accessKeyId", accessKeyId),
              ...Args.some("username", username),
              ...Args.some("credential", Option.map(secret, Redacted.value)),
            },
          }),
        ),
      );
      yield* showIntegration(updated);
    }),
).pipe(
  Command.withDescription(
    "Rename an integration, or replace its address, access key, username, or credential",
  ),
);

const integrationDelete = Command.make(
  "delete",
  { integration: integrationId },
  ({ integration }) =>
    Calls.send((api) =>
      Effect.flatMap(Parents.orgOf(api, integration), (orgId) =>
        api.gateway.deleteIntegration({
          params: { orgId, integrationId: integration },
        }),
      ),
    ).pipe(Effect.andThen(Render.done(`deleted ${integration}`, { integrationId: integration }))),
).pipe(Command.withDescription("Delete an integration nothing uses"));

export const integration = Command.make("integration").pipe(
  Command.withDescription(
    "Manage an organisation's Cloudflare, Git, S3, and registry integrations; credentials come from a file, stdin, or the environment",
  ),
  Command.withSubcommands([
    integrationList,
    integrationCreate,
    integrationUpdate,
    integrationDelete,
  ]),
);
