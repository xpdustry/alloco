import { HttpApiError, HttpApiMiddleware } from "effect/http-api";

export class Undeclared extends HttpApiMiddleware.Service<Undeclared>()(
  "alloco/contract/Undeclared",
  { error: HttpApiError.BadRequestProblem },
) {}
