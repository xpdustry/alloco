/**
 * A Discord that runs on this machine, for tests and the fake node: it takes webhook messages as
 * Discord's documentation says it does (Execute and Edit Webhook Message, Components v2), refuses
 * the ones Discord would, and answers what a test scripts: a 429, a failure, a deleted webhook or
 * message, a redirect, or nothing at all. A webhook whose id ends in 503 always fails, and one ending
 * in 404 is deleted, so the fake node can show every state.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real socket, as the client meets Discord's.
import * as NodeHttp from "node:http";

import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Webhook from "./DiscordWebhook.ts";

/** What a test scripts the next request to get, instead of Discord's usual answer. */
export type Scripted =
  | {
      /** Answered only once this settles, as Discord would have answered then. */
      readonly before?: Promise<void>;
      readonly status?: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
    }
  | "hang";

export interface Seen {
  readonly method: string;
  readonly webhook: string;
  readonly messageId: string | null;
  readonly query: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
  /** What Discord would have refused in it; empty when it would take it. */
  readonly problems: ReadonlyArray<string>;
}

interface Shape {
  readonly origin: string;
  /** Every request so far, in order. */
  readonly seen: Effect.Effect<ReadonlyArray<Seen>>;
  /** The messages as Discord holds them now, by id. */
  readonly messages: Effect.Effect<ReadonlyMap<string, Readonly<Record<string, unknown>>>>;
  readonly script: (...answers: ReadonlyArray<Scripted>) => Effect.Effect<void>;
  /** Deletes a message, as someone in the channel would. */
  readonly deleteMessage: (id: string) => Effect.Effect<void>;
  /** Deletes the webhook: every later call answers 404 Unknown Webhook. */
  readonly deleteWebhook: (id: string) => Effect.Effect<void>;
}

export class FakeDiscord extends Context.Service<FakeDiscord, Shape>()(
  "alloco/system/FakeDiscord",
) {}

/** A webhook URL as people paste it; the token is made up. */
export const URL_PASTED = `https://discord.com/api/webhooks/1188000000000000001/${"T".repeat(68)}`;

const IS_COMPONENTS_V2 = 1 << 15;
/** What a webhook no app owns may send: Text Displays and Separators, in one Container or not. */
const PLAIN_COMPONENTS = new Set([10, 14]);
const CONTAINER = 17;
const SNOWFLAKE = /^\d{17,20}$/u;
const ROUTE = /^\/api\/v10\/webhooks\/(\d+)\/([\w-]+)(?:\/messages\/(\d+))?$/u;

const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) ? Object.fromEntries(Object.entries(value)) : {};

const textsIn = (components: unknown): ReadonlyArray<string> =>
  !Array.isArray(components)
    ? []
    : components.flatMap((raw) => {
        const { content, components: inner } = fieldsOf(raw);
        return [...(typeof content === "string" ? [content] : []), ...textsIn(inner)];
      });

/** Whom a message mentions, and pings if it is new: those its text mentions, unescaped, and `allowed_mentions` names. */
export const pingedBy = (body: Readonly<Record<string, unknown>>): ReadonlyArray<string> => {
  const { users, roles } = fieldsOf(body["allowed_mentions"]);
  const named = (ids: unknown, id: string | undefined) => Array.isArray(ids) && ids.includes(id);
  return textsIn(body["components"])
    .flatMap((text) => [...text.matchAll(/(?<!\\)<@(&?)(\d+)>/gu)])
    .filter(([, role, id]) => named(role === "&" ? roles : users, id))
    .map(([mention]) => mention);
};

/** What Discord's documentation says it refuses in a Components v2 webhook message. */
export const problemsOf = (
  method: string,
  query: Readonly<Record<string, string>>,
  body: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> => {
  const { flags, components, allowed_mentions: mentions } = body;
  const { parse, users = [], roles = [] } = fieldsOf(mentions);
  const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
  const top = listOf(components).map(fieldsOf);
  const inner = top.flatMap((component) => listOf(component["components"]).map(fieldsOf));
  const texts = textsIn(components);
  const posts = method === "POST";
  const isId = (id: unknown) => SNOWFLAKE.test(String(id));
  const checks: ReadonlyArray<readonly [boolean, string]> = [
    [query["with_components"] !== "true", "components ignored without with_components"],
    [posts && query["wait"] !== "true", "no message id without wait=true"],
    [posts && (Number(flags) & IS_COMPONENTS_V2) === 0, "not a Components v2 message"],
    [!posts && (Number(flags ?? 0) & ~IS_COMPONENTS_V2) !== 0, "a flag an edit cannot set"],
    [top.length === 0 || texts.includes(""), "an empty message or text"],
    [top.length + inner.length > 40, "more than 40 components"],
    [texts.join("").length > 4000, "more than 4000 characters of text"],
    [
      !top.every(({ type }) => type === CONTAINER || PLAIN_COMPONENTS.has(Number(type))) ||
        !inner.every(({ type }) => PLAIN_COMPONENTS.has(Number(type))),
      "a component that needs an app, or that cannot sit there",
    ],
    // Discord would take these. Alloco never sends them, as they let any text ping.
    [!Array.isArray(parse) || parse.length > 0, "any mention allowed"],
    [
      [users, roles].some((ids) => listOf(ids).length > 100 || !listOf(ids).every(isId)),
      "allowed_mentions are not at most 100 IDs",
    ],
  ];
  return checks.flatMap(([refused, problem]) => (refused ? [problem] : []));
};

const make = Effect.gen(function* () {
  const seen: Array<Seen> = [];
  const messages = new Map<string, Readonly<Record<string, unknown>>>();
  const deleted = new Set<string>();
  const answers: Array<Scripted> = [];
  const hanging = new Set<NodeHttp.ServerResponse>();
  let next = 1_200_000_000_000_000_000n;

  const answer = (
    response: NodeHttp.ServerResponse,
    status: number,
    body?: unknown,
    headers = {},
  ) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body === undefined ? "" : Option.getOrElse(encodeJson(body), () => ""));
  };

  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fake");
      const route = ROUTE.exec(url.pathname);
      const method = request.method ?? "GET";
      if (route === null || route[1] === undefined)
        return answer(response, 404, { code: 0, message: "404: Not Found" });
      const query = Object.fromEntries(url.searchParams);
      const decoded = decodeBody(Buffer.concat(chunks).toString("utf8") || "{}");
      if (decoded._tag === "None") {
        return answer(response, 400, {
          code: 50109,
          message: "The request body contains invalid JSON.",
        });
      }
      const body = decoded.value;
      const messageId = route[3] ?? null;
      const problems = problemsOf(method, query, body);
      seen.push({ method, webhook: route[1], messageId, query, body, problems });
      const webhook = route[1];
      const respond = (scripted: Scripted | undefined): void => {
        if (scripted === "hang") return void hanging.add(response);
        if (scripted?.before !== undefined) {
          hanging.add(response);
          const { status, body: said, headers } = scripted;
          return void scripted.before.then(() => {
            hanging.delete(response);
            respond(
              status === undefined ? undefined : { status, body: said, headers: headers ?? {} },
            );
          });
        }
        if (scripted?.status !== undefined) {
          return answer(response, scripted.status, scripted.body, scripted.headers);
        }
        // So the fake node can show each state: such webhooks always fail, or are gone.
        if (webhook.endsWith("503")) return answer(response, 503, { message: "upstream" });
        if (deleted.has(webhook) || webhook.endsWith("404")) {
          return answer(response, 404, { code: 10015, message: "Unknown Webhook" });
        }
        if (problems.length > 0) {
          return answer(response, 400, {
            code: 50035,
            message: "Invalid Form Body",
            errors: problems,
          });
        }
        if (method === "POST") {
          const id = String(next++);
          messages.set(id, { ...body, webhook, thread: query["thread_id"] ?? null });
          return answer(response, 200, { id, channel_id: "1188000000000000002", ...body });
        }
        if (method === "PATCH" && messageId !== null) {
          const held = messages.get(messageId);
          // A message is found only through the webhook and in the thread it was posted in.
          if (
            held === undefined ||
            held["webhook"] !== webhook ||
            held["thread"] !== (query["thread_id"] ?? null)
          ) {
            return answer(response, 404, { code: 10008, message: "Unknown Message" });
          }
          messages.set(messageId, { ...held, ...body, flags: held["flags"] });
          return answer(response, 200, { id: messageId, ...messages.get(messageId) });
        }
        answer(response, 405, { code: 0, message: "405: Method Not Allowed" });
      };
      respond(answers.shift());
    });
  });

  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0));
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        for (const response of hanging) response.destroy();
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );

  return FakeDiscord.of({
    origin: `http://127.0.0.1:${port}`,
    seen: Effect.sync(() => [...seen]),
    messages: Effect.sync(() => new Map(messages)),
    script: (...scripted) => Effect.sync(() => void answers.push(...scripted)),
    deleteMessage: (id) => Effect.sync(() => void messages.delete(id)),
    deleteWebhook: (id) => Effect.sync(() => void deleted.add(id)),
  });
});

export const layer = Layer.effect(FakeDiscord, make);

/** The node's Discord client, pointed at the fake. */
export const client = Layer.unwrap(
  Effect.gen(function* () {
    const fake = yield* FakeDiscord;
    return Webhook.layer({ origin: fake.origin });
  }),
).pipe(Layer.provide(Client.layer));
