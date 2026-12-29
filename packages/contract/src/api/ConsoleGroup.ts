import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Console from "../Console.ts";
import { EngineOffline } from "../Errors.ts";
import * as Exec from "../Exec.ts";
import { Authentication } from "./Authentication.ts";
import { UnitParams, Query, get, post } from "./Endpoints.ts";

export class ConsoleGroup extends HttpApiGroup.make("console")
  .add(
    post("sendConsoleCommand", "/units/:unitId/console/commands", {
      params: UnitParams,
      payload: Console.ConsoleCommand,
      success: Console.ConsoleCommandSent,
    }),
    get("readConsoleOutput", "/units/:unitId/console/output", {
      params: UnitParams,
      query: {
        after: Schema.optional(Query.seq).annotate({
          description: "Lines after this `seq`, oldest first.",
        }),
        before: Schema.optional(Query.seq).annotate({
          description:
            "Newest lines before this `seq` (pass `oldestSeq` to page back), oldest first.",
        }),
        limit: Schema.optional(Query.outputLimit),
      },
      success: Console.ConsoleOutput,
    }),
    post("execInUnit", "/units/:unitId/exec", {
      params: UnitParams,
      payload: Exec.ExecRequest,
      success: Exec.ExecResult,
      error: EngineOffline,
    }),
  )
  .middleware(Authentication) {}
