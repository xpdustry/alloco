import { LostAnswers } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import { LOST_ANSWER } from "../ui/problem.ts";

/** A typed client drops the request from its errors, so a lost answer gets a status of its own. */
export const layer = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(
    HttpClient.HttpClient,
    HttpClient.transform((response, request) => {
      const lost = Effect.sync(() =>
        HttpClientResponse.fromWeb(request, new Response(null, { status: LOST_ANSWER })),
      );
      return response.pipe(
        Effect.flatMap(LostAnswers.whole),
        Effect.filterOrElse(
          ({ status }) => !LostAnswers.isLostStatus(request, status),
          () => lost,
        ),
        Effect.catchIf(LostAnswers.isLost, () => lost),
      );
    }),
  ),
);
