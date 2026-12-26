import {
  Busy,
  Conflict,
  Forbidden,
  NotFound,
  Unauthenticated,
  Unavailable,
  ValidationProblem,
} from "../Errors.ts";

export const SharedRefusals = [
  Unauthenticated,
  Forbidden,
  NotFound,
  Conflict,
  Busy,
  ValidationProblem,
  // Before any endpoint runs: the data disk failed, or an update still settles.
  Unavailable,
] as const;
