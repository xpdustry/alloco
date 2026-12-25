import { Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";
import * as Parents from "./ResourceParentClient.ts";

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
  "Cloudflare zone, Git URL prefix (https://host[/path]), S3 endpoint origin or registry host[:port] (docker.io for Docker Hub). Omit for Discord";

const credential = Input.secretFlags(
  "credential",
  "the credential (API token, Git token, S3 secret access key, registry password or token, or Discord webhook URL)",
);

const switched = (name: string, what: string) =>
  Flag.Literals(name, ["on", "off"]).pipe(
    Flag.withDescription(`Also report ${what} to Discord (off by default)`),
    Flag.optional,
  );

const pinged = (name: string, who: "user" | "role") =>
  Flag.String(name).pipe(
    Flag.withMetavar("ID"),
    Flag.withDescription(`Ping this Discord ${who} ID for new problems. Repeat for more IDs`),
    Flag.mapEffect(
      Args.parse(
        Gateway.DiscordSnowflake,
        undefined,
        `--${name}: expected the 17 to 19 digits Discord's Copy ${who === "user" ? "User" : "Role"} ID gives`,
      ),
    ),
    Flag.atLeast(0),
  );

const sends = {
  startsAndStops: switched("starts-and-stops", "server starts and stops"),
  deploys: switched("deploys", "deployments"),
  pingUsers: pinged("ping-user", "user"),
  pingRoles: pinged("ping-role", "role"),
};

interface Sends {
  readonly startsAndStops: Option.Option<"on" | "off">;
  readonly deploys: Option.Option<"on" | "off">;
  readonly pingUsers: ReadonlyArray<string>;
  readonly pingRoles: ReadonlyArray<string>;
}

/** What a `discord` integration is asked to send and ping, if anything was said. */
const discordOf = (given: Sends, clearPings = false) => {
  const isOn = (choice: "on" | "off") => choice === "on";
  const choices = {
    ...Args.some("startsAndStops", Option.map(given.startsAndStops, isOn)),
    ...Args.some("deploys", Option.map(given.deploys, isOn)),
    ...(clearPings || given.pingUsers.length > 0 ? { pingUsers: given.pingUsers } : {}),
    ...(clearPings || given.pingRoles.length > 0 ? { pingRoles: given.pingRoles } : {}),
  };
  return Object.keys(choices).length === 0 ? {} : { discord: choices };
};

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
        "cloudflare (DNS certificates), git (private builds), s3 (backups), registry (private images), or discord (problems in a channel)",
      ),
    ),
    address: Args.flag("address", Address.schema, ADDRESS).pipe(Flag.optional),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    username: Args.flag("username", Username, "Registry username (registry only)").pipe(
      Flag.optional,
    ),
    ...sends,
    ...credential,
  },
  ({ org, name, kind, address, accessKeyId, username, file, env, ...sends }) =>
    Effect.gen(function* () {
      const secret = yield* Input.requiredSecret("credential", { file, env });
      const created = yield* Calls.send((api) =>
        api.gateway.createIntegration({
          params: { orgId: org },
          payload: {
            name,
            kind,
            ...Args.some("address", address),
            ...Args.some("accessKeyId", accessKeyId),
            ...Args.some("username", username),
            ...discordOf(sends),
            credential: Redacted.value(secret),
          },
        }),
      );
      yield* showIntegration(created);
    }),
).pipe(
  Command.withDescription(
    "Connect an organisation to Cloudflare, a Git host, S3, an image registry, or a Discord channel",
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
    address: Args.flag("address", Address.schema, ADDRESS).pipe(Flag.optional),
    accessKeyId: Args.flag("access-key-id", AccessKeyId, "New S3 access key ID (s3 only)").pipe(
      Flag.optional,
    ),
    username: Args.flag("username", Username, "New registry username (registry only)").pipe(
      Flag.optional,
    ),
    ...sends,
    clearPings: Flag.Boolean("clear-pings").pipe(
      Flag.withDescription(
        "Clear both Discord ping lists before applying --ping-user and --ping-role",
      ),
      Flag.withDefault(false),
    ),
    ...credential,
    revision: Args.revision,
  },
  ({
    integration,
    name,
    address,
    accessKeyId,
    username,
    clearPings,
    file,
    env,
    revision,
    ...sends
  }) =>
    Effect.gen(function* () {
      const discord = discordOf(sends, clearPings);
      const secret = yield* Input.secret("credential", { file, env });
      if (
        Option.isNone(name) &&
        Option.isNone(address) &&
        Option.isNone(accessKeyId) &&
        Option.isNone(username) &&
        !("discord" in discord) &&
        Option.isNone(secret)
      ) {
        return yield* usage(
          "pass --name, --address, --access-key-id, --username, --starts-and-stops, --deploys, --ping-user, --ping-role, --clear-pings, --credential-file, or --credential-env",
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
              ...discord,
              ...Args.some("credential", Option.map(secret, Redacted.value)),
            },
          }),
        ),
      );
      yield* showIntegration(updated);
    }),
).pipe(
  Command.withDescription(
    "Change an integration's name, address, access key, username, credential or Discord notifications. Each of --ping-user and --ping-role replaces its entire list. Omitted lists stay unchanged unless you pass --clear-pings",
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

const integrationTest = Command.make("test", { integration: integrationId }, ({ integration }) =>
  Effect.gen(function* () {
    const tested = yield* Calls.send((api) =>
      Effect.flatMap(Parents.orgOf(api, integration), (orgId) =>
        api.gateway.testIntegration({ params: { orgId, integrationId: integration } }),
      ),
    );
    const delivery = tested.discord?.lastDelivery;
    if (delivery?.ok === false) {
      return yield* stop(
        EXIT.failed,
        `error: ${delivery.detail ?? "Discord did not take the test"}`,
      );
    }
    yield* Render.done(`sent a test message through ${tested.name}`, {
      integrationId: integration,
    });
  }),
).pipe(Command.withDescription("Send a test message through a Discord integration"));

export const integration = Command.make("integration").pipe(
  Command.withDescription(
    "Manage an organisation's Cloudflare, Git, S3, registry and Discord integrations; credentials come from a file, stdin, or the environment (org.manage to change or test them; settings.read on the organisation too to say what Discord gets)",
  ),
  Command.withSubcommands([
    integrationList,
    integrationCreate,
    integrationUpdate,
    integrationTest,
    integrationDelete,
  ]),
);
