import { Undeclared } from "@alloco/contract";
import { HttpApi, type HttpApiGroup, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type { Command } from "effect/ui";

import { lasting, type Outcome } from "./Mutations.ts";

/** Applies the shared `/api` prefix, problem middleware, and strict parse options to a feature's `HttpApi`. */
export const panelApi = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) =>
  api
    .prefix("/api")
    .middleware(HttpApiMiddleware.ProblemDetails)
    .middleware(Undeclared)
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" });

/** Builds a `layerLasting` layer for a `Command.Service` with its base `.layer` already provided. */
export const lastingLayer = <
  Self,
  Name extends string,
  Args,
  Success extends Schema.Top,
  Error extends Schema.Top,
  Group extends string,
  E,
  R,
>(
  command: Command.Service<Self, Name, Args, Success, false, Error, Group>,
  layer: Layer.Layer<Self, E, R>,
  outcomeOf: (args: Args) => Outcome,
) => lasting(command, outcomeOf).pipe(Layer.provide(layer));
