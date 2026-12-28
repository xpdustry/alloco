import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as CloudflareIps from "./CloudflareIps.ts";

export const V4_URL = "https://ranges.test/ips-v4";
export const V6_URL = "https://ranges.test/ips-v6";

export const V4 = ["173.245.48.0/20", "103.21.244.0/22"] as const;
export const V6 = ["2400:cb00::/32", "2606:4700::/32"] as const;

interface Answer {
  readonly status: number;
  readonly body: string;
}

const scripted = (answers: Readonly<Record<string, Answer>>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const answer = answers[request.url] ?? { status: 404, body: "" };
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(answer.body, { status: answer.status })),
      );
    }),
  );

const lines = (cidrs: ReadonlyArray<string>) => `${cidrs.join("\n")}\n`;

export const layer = (
  answers: Readonly<Record<string, Answer>> = {
    [V4_URL]: { status: 200, body: lines(V4) },
    [V6_URL]: { status: 200, body: lines(V6) },
  },
) => CloudflareIps.layer({ v4Url: V4_URL, v6Url: V6_URL }).pipe(Layer.provide(scripted(answers)));
