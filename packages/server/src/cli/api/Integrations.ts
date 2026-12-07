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
import * as Render from "./Render.ts";

const integrationRow = (integration: Gateway.Integration) => [
  integration.id,
  integration.name,
  integration.kind,
  integration.address,
  Render.orDash(integration.accessKeyId),
  integration.hasCredential ? "set" : "-",
];

const HEADERS = ["INTEGRATION", "NAME", "KIND", "ADDRESS", "ACCESS KEY", "CREDENTIAL"];

const showIntegrations = Render.answer(Gateway.IntegrationList, (list) =>
  Render.table(HEADERS, Arr.map(list.integrations, integrationRow)),
);
const showIntegration = Render.answer(Gateway.Integration, (integration) =>
  Render.table(HEADERS, [integrationRow(integration)]),
);

const integrationId = Args.argument("integration", Ids.IntegrationId, "Integration ID (int_...)");

const Address = Gateway.IntegrationCreate.fields.address;
const AccessKeyId = Gateway.IntegrationCreate.fields.accessKeyId.schema;

const ADDRESS =
  "cloudflare: the zone its token edits; git: https://host[/path] its repositories lie under; s3: the endpoint origin";

const credential = Input.secretFlags(
  "credential",
  "the credential (API token, Git token, or S3 secret access key)",
);

const integrationList = Command.make("list", { org: Args.org }, ({ org }) =>
  Calls.read((api) => api.gateway.listIntegrations({ params: { orgId: org } }), showIntegrations),
).pipe(Command.withDescription("List an organisation's integrations; credentials never show"));

const integrationCreate = Command.make(
  "create",
  {
    org: Args.org,
    name: Args.name("Integration name"),
    kind: Flag.Literals("kind", Gateway.IntegrationKind.literals).pipe(
      Flag.withDescription("cloudflare (DNS certificates), git (private builds), or s3 (backups)"),
    ),
    address: Args.flag("address", Address, ADDRESS),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    ...credential,
    approval: Calls.approval,
  },
  ({ org, name, kind, address, accessKeyId, file, env, approval }) =>
    Effect.gen(function* () {
      const secret = yield* Input.requiredSecret("credential", { file, env });
      const created = yield* Calls.send(approval, (api, headers) =>
        api.gateway.createIntegration({
          params: { orgId: org },
          headers,
          payload: {
            name,
            kind,
            address,
            ...Args.some("accessKeyId", accessKeyId),
            credential: Redacted.value(secret),
          },
        }),
      );
      yield* showIntegration(created);
    }),
).pipe(Command.withDescription("Connect an organisation to Cloudflare, a Git host, or S3"));

const integrationRevision = (api: Client.V1, org: Ids.OrgId, integration: Ids.IntegrationId) =>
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

const integrationUpdate = Command.make(
  "update",
  {
    org: Args.org,
    integration: integrationId,
    name: Args.name("New integration name").pipe(Flag.optional),
    address: Args.flag("address", Address, ADDRESS).pipe(Flag.optional),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "New S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    ...credential,
    revision: Args.revision,
    approval: Calls.approval,
  },
  ({ org, integration, name, address, accessKeyId, file, env, revision, approval }) =>
    Effect.gen(function* () {
      const secret = yield* Input.secret("credential", { file, env });
      if (
        Option.isNone(name) &&
        Option.isNone(address) &&
        Option.isNone(accessKeyId) &&
        Option.isNone(secret)
      ) {
        return yield* usage(
          "pass --name, --address, --access-key-id, --credential-file, or --credential-env",
        );
      }
      const updated = yield* Calls.revise(
        approval,
        revision,
        (api) => integrationRevision(api, org, integration),
        (api, headers, based) =>
          api.gateway.updateIntegration({
            params: { orgId: org, integrationId: integration },
            headers,
            payload: {
              revision: based,
              ...Args.some("name", name),
              ...Args.some("address", address),
              ...Args.some("accessKeyId", accessKeyId),
              ...Args.some("credential", Option.map(secret, Redacted.value)),
            },
          }),
      );
      yield* showIntegration(updated);
    }),
).pipe(
  Command.withDescription(
    "Rename an integration, or replace its address, access key, or credential",
  ),
);

const integrationDelete = Command.make(
  "delete",
  { org: Args.org, integration: integrationId, approval: Calls.approval },
  ({ org, integration, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.gateway.deleteIntegration({
        params: { orgId: org, integrationId: integration },
        headers,
      }),
    ).pipe(Effect.andThen(Render.done(`deleted ${integration}`, { integrationId: integration }))),
).pipe(Command.withDescription("Delete an integration nothing uses"));

export const integration = Command.make("integration").pipe(
  Command.withDescription(
    "Manage an organisation's Cloudflare, Git, and S3 integrations; credentials come from a file, stdin, or the environment",
  ),
  Command.withSubcommands([
    integrationList,
    integrationCreate,
    integrationUpdate,
    integrationDelete,
  ]),
);
