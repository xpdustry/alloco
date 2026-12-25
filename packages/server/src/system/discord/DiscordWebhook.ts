/**
 * The two calls alloco makes to a Discord webhook. Its URL holds the token, so it is never logged,
 * traced or put in an error: requests run untraced, and transport errors are replaced by fixed
 * words. Only `https://discord.com` is ever called (`DiscordUrls` accepts no other), following no
 * redirect.
 */
import { readText } from "@alloco/core/http/BoundedBody.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { Webhook } from "#catalog/DiscordUrls.ts";

export type { Webhook };

/**
 * Why Discord did not take a message. `gone`: the webhook is deleted or its token wrong (401, 403
 * or 404), so it must not be used again. `deleted`: the message to edit is gone. `limited`: wait
 * `retryAfter` milliseconds. `down`: Discord failed or did not answer; try again later.
 * `refused`: Discord found the message itself wrong.
 */
export class DiscordError extends Schema.TaggedError<DiscordError>()("DiscordError", {
  reason: Schema.Literals(["gone", "deleted", "limited", "down", "refused"]),
  detail: Schema.String,
  retryAfter: Schema.optionalKey(Schema.Finite),
}) {}

/**
 * A Components v2 message body: `components` only. `parse` stays empty, so nothing in its text
 * pings anyone but the `users` and `roles` named here.
 */
export interface Payload {
  readonly flags?: number;
  readonly components: ReadonlyArray<unknown>;
  readonly allowed_mentions: {
    readonly parse: ReadonlyArray<never>;
    readonly users?: ReadonlyArray<string>;
    readonly roles?: ReadonlyArray<string>;
  };
}

interface Shape {
  /** Posts a message and returns its id. */
  readonly post: (hook: Webhook, body: Payload) => Effect.Effect<string, DiscordError>;
  readonly edit: (
    hook: Webhook,
    messageId: string,
    body: Payload,
  ) => Effect.Effect<void, DiscordError>;
}

export class Discord extends Context.Service<Discord, Shape>()("alloco/system/Discord") {}

export interface Options {
  /** Where Discord's API is: only a fake Discord changes it. */
  readonly origin?: string;
  readonly timeout?: Duration.Duration;
}

const MAX_BODY = 64 * 1024;
const USER_AGENT = "DiscordBot (https://github.com/xpdustry/alloco, 1)";

const Answer = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.Finite),
  message: Schema.optionalKey(Schema.String),
  retry_after: Schema.optionalKey(Schema.Finite),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer));

const UNKNOWN_MESSAGE = 10008;

/** The longest wait: a Discord that asks for more is waited on this long, then asked again. */
export const MAX_WAIT = 60 * 60 * 1000;

/**
 * How long a 429 asks to wait: `retry_after` seconds, else `Retry-After` in seconds or as a date,
 * kept between a second and `MAX_WAIT`. Anything else is a minute.
 */
const waitOf = (retryAfter: number | undefined, header: string | undefined, now: number) => {
  const seconds =
    retryAfter ??
    (header !== undefined && /^\s*\d+(\.\d+)?\s*$/u.test(header) ? Number(header) : undefined);
  const millis = seconds === undefined ? Date.parse(header ?? "") - now : seconds * 1000;
  return Number.isFinite(millis) ? Math.min(Math.max(millis, 1000), MAX_WAIT) : 60_000;
};

const failure = (reason: DiscordError["reason"], detail: string, retryAfter?: number) =>
  DiscordError.make({ reason, detail, ...(retryAfter === undefined ? {} : { retryAfter }) });

/**
 * The error an answer that is not a success stands for, in words safe to show and store. Only a
 * 400 says the message itself is wrong; any other answer, a redirect included, is tried again.
 */
const errorOf = (status: number, text: string, retryHeader: string | undefined, now: number) => {
  const answer = decodeAnswer(text);
  const said = answer._tag === "Some" ? answer.value : {};
  const discordSays = said.message === undefined ? "" : `: ${said.message.slice(0, 200)}`;
  if (status === 429) {
    const wait = waitOf(said.retry_after, retryHeader, now);
    return failure("limited", `Discord asked alloco to wait ${Math.ceil(wait / 1000)} s.`, wait);
  }
  if (status === 404 && said.code === UNKNOWN_MESSAGE) {
    return failure("deleted", "The message was deleted in Discord.");
  }
  if (status === 401 || status === 403 || status === 404) {
    return failure(
      "gone",
      `Discord refused the webhook (${status}${discordSays}). It was deleted, or its URL is wrong.`,
    );
  }
  if (status === 400) return failure("refused", `Discord refused the message (400${discordSays}).`);
  return failure("down", `Discord answered ${status}. alloco tries again.`);
};

const make = Effect.fn("Discord.make")(function* (options: Options) {
  const client = yield* HttpClient.HttpClient;
  const origin = options.origin ?? "https://discord.com";
  const timeout = options.timeout ?? Duration.seconds(10);

  const call = Effect.fn("Discord.call")(
    function* (request: HttpClientRequest.HttpClientRequest, hook: Webhook) {
      yield* TxScope.assertOutsideWriteTx("Discord.call");
      const response = yield* client.execute(
        request.pipe(
          HttpClientRequest.setUrlParams({
            with_components: "true",
            ...(hook.threadId === null ? {} : { thread_id: hook.threadId }),
          }),
          HttpClientRequest.setHeader("user-agent", USER_AGENT),
        ),
      );
      const text = yield* readText(response, MAX_BODY);
      if (response.status === 200) return text;
      const now = yield* Clock.currentTimeMillis;
      return yield* errorOf(response.status, text, response.headers["retry-after"], now);
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        // The URL holds the token: no span records it, and no transport error is passed on.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.catchTags({
          HttpClientError: () => Effect.fail(failure("down", "Discord could not be reached.")),
          BodyTooLarge: () => Effect.fail(failure("down", "Discord answered too much.")),
        }),
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(failure("down", `Discord did not answer in ${Duration.format(timeout)}.`)),
        }),
      ),
  );

  const base = (hook: Webhook) => `${origin}/api/v10/webhooks/${hook.id}/${hook.token}`;

  const post: Shape["post"] = (hook, body) =>
    call(
      HttpClientRequest.post(base(hook)).pipe(
        HttpClientRequest.setUrlParam("wait", "true"),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
      hook,
    ).pipe(
      Effect.flatMap((text) => {
        const id = decodeAnswer(text);
        return id._tag === "Some" && id.value.id !== undefined
          ? Effect.succeed(id.value.id)
          : Effect.fail(failure("down", "Discord answered without the message's id."));
      }),
    );

  const edit: Shape["edit"] = (hook, messageId, body) =>
    Effect.asVoid(
      call(
        HttpClientRequest.patch(`${base(hook)}/messages/${messageId}`).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
        hook,
      ),
    );

  return Discord.of({ post, edit });
});

export const layer = (options: Options = {}) => Layer.effect(Discord, make(options));
