/**
 * Middleware that rejects query parameters or request bodies on endpoints that declare none,
 * matching the strict excess-property check on declared schemas.
 */
import { HttpApiError, HttpApiMiddleware } from "effect/http-api";

export class Undeclared extends HttpApiMiddleware.Service<Undeclared>()(
  "alloco/contract/Undeclared",
  { error: HttpApiError.BadRequestProblem },
) {}
