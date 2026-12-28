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
import * as Res from "./CliResource.ts";
import * as Input from "./FileInput.ts";
import * as Parents from "./ResourceParentClient.ts";

const integrations = Render.presenter({
  item: Gateway.Integration,
  list: Gateway.IntegrationList,
  items: (l) => l.integrations,
  headers: ["INTEGRATION", "NAME", "KIND", "ADDRESS", "ACCESS KEY/USER", "CREDENTIAL"],
  row: (i) => [
    i.id,
    i.name,
    i.kind,
    i.address,
    Render.orDash(i.accessKeyId ?? i.username),
    i.hasCredential ? "set" : "-",
  ],
});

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

const discordOf = (given: Sends, clearPings = false) => {
  const isOn = (choice: "on" | "off") => choice === "on";
  const choices = {
    ...Args.pickSome({
      startsAndStops: Option.map(given.startsAndStops, isOn),
      deploys: Option.map(given.deploys, isOn),
    }),
    ...(clearPings || given.pingUsers.length > 0 ? { pingUsers: given.pingUsers } : {}),
    ...(clearPings || given.pingRoles.length > 0 ? { pingRoles: given.pingRoles } : {}),
  };
  return Object.keys(choices).length === 0 ? {} : { discord: choices };
};

const integrationList = Res.readCmd(
  "list",
  "List an organisation's integrations; credentials never show",
  { org: Args.orgFlag },
  (api, { org }) => api.gateway.listIntegrations({ params: { orgId: org } }),
  integrations.list,
);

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
    address: Args.optFlag("address", Address.schema, ADDRESS),
    accessKeyId: Args.optFlag("access-key-id", AccessKeyId, "S3 access key ID (s3 only)"),
    username: Args.optFlag("username", Username, "Registry username (registry only)"),
    ...sends,
    ...credential,
  },
  ({ org, name, kind, address, accessKeyId, username, file, env, ...rest }) =>
    Effect.gen(function* () {
      const secret = yield* Input.requiredSecret("credential", { file, env });
      const created = yield* Calls.send((api) =>
        api.gateway.createIntegration({
          params: { orgId: org },
          payload: {
            name,
            kind,
            ...Args.pickSome({ address, accessKeyId, username }),
            ...discordOf(rest),
            credential: Redacted.value(secret),
          },
        }),
      );
      yield* integrations.one(created);
    }),
).pipe(
  Command.withDescription(
    "Connect an organisation to Cloudflare, a Git host, S3, an image registry, or a Discord channel",
  ),
);

const basis = Effect.fn("Integrations.basis")(function* (
  api: Client.V1,
  integration: Ids.IntegrationId,
  revision: Option.Option<number>,
) {
  const orgId = yield* Parents.orgOf(api, integration);
  const based = Option.isSome(revision)
    ? revision.value
    : yield* api.gateway.listIntegrations({ params: { orgId } }).pipe(
        Effect.flatMap((list) =>
          Option.match(
            Arr.findFirst(list.integrations, (one) => one.id === integration),
            {
              onNone: () => stop(EXIT.notFound, `error: no integration ${integration} in ${orgId}`),
              onSome: (found) => Effect.succeed(found.revision),
            },
          ),
        ),
      );
  return { orgId, based };
});

const integrationUpdate = Command.make(
  "update",
  {
    integration: integrationId,
    name: Args.name("New integration name").pipe(Flag.optional),
    address: Args.optFlag("address", Address.schema, ADDRESS),
    accessKeyId: Args.optFlag("access-key-id", AccessKeyId, "New S3 access key ID (s3 only)"),
    username: Args.optFlag("username", Username, "New registry username (registry only)"),
    ...sends,
    clearPings: Args.boolFlag(
      "clear-pings",
      "Clear both Discord ping lists before applying --ping-user and --ping-role",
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
    ...rest
  }) =>
    Effect.gen(function* () {
      const discord = discordOf(rest, clearPings);
      const secret = yield* Input.secret("credential", { file, env });
      const fields = {
        ...Args.pickSome({
          name,
          address,
          accessKeyId,
          username,
          credential: Option.map(secret, Redacted.value),
        }),
        ...discord,
      };
      if (Object.keys(fields).length === 0) {
        return yield* usage(
          "pass --name, --address, --access-key-id, --username, --starts-and-stops, --deploys, --ping-user, --ping-role, --clear-pings, --credential-file, or --credential-env",
        );
      }
      const updated = yield* Calls.send((api) =>
        Effect.flatMap(basis(api, integration, revision), ({ orgId, based }) =>
          api.gateway.updateIntegration({
            params: { orgId, integrationId: integration },
            payload: { revision: based, ...fields },
          }),
        ),
      );
      yield* integrations.one(updated);
    }),
).pipe(
  Command.withDescription(
    "Change an integration's name, address, access key, username, credential or Discord notifications. Each of --ping-user and --ping-role replaces its entire list. Omitted lists stay unchanged unless you pass --clear-pings",
  ),
);

const integrationDelete = Res.deleteCmd(
  "delete",
  "Delete an integration nothing uses",
  { integration: integrationId },
  (api, { integration }) =>
    Effect.flatMap(Parents.orgOf(api, integration), (orgId) =>
      api.gateway.deleteIntegration({ params: { orgId, integrationId: integration } }),
    ),
  ({ integration }) => [`deleted ${integration}`, { integrationId: integration }],
);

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

export const integration = Res.group(
  "integration",
  "Manage an organisation's Cloudflare, Git, S3, registry and Discord integrations; credentials come from a file, stdin, or the environment (org.manage to change or test them; settings.read on the organisation too to say what Discord gets)",
  [integrationList, integrationCreate, integrationUpdate, integrationTest, integrationDelete],
);
