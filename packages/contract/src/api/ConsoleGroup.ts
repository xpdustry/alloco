/** REST console endpoints for agents; the panel WebSocket is documented in `Streams.ts`. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Console from "../Console.ts";
import * as Exec from "../Exec.ts";
import { Authentication } from "./Authentication.ts";
import { EngineRefusals, Query, Refusals, UnitParams } from "./Endpoints.ts";

export class ConsoleGroup extends HttpApiGroup.make("console")
  .add(
    HttpApiEndpoint.post("sendConsoleCommand", "/units/:unitId/console/commands", {
      params: UnitParams,
      payload: Console.ConsoleCommand,
      success: Console.ConsoleCommandSent,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readConsoleOutput", "/units/:unitId/console/output", {
      params: UnitParams,
      query: { after: Schema.optional(Query.seq), limit: Schema.optional(Query.outputLimit) },
      success: Console.ConsoleOutput,
      error: Refusals,
    }),
    HttpApiEndpoint.post("execInUnit", "/units/:unitId/exec", {
      params: UnitParams,
      payload: Exec.ExecRequest,
      success: Exec.ExecResult,
      error: EngineRefusals,
    }),
  )
  .middleware(Authentication) {}
