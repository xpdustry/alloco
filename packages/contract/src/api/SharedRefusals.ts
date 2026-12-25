import {
  Busy,
  Conflict,
  Forbidden,
  NotFound,
  Unauthenticated,
  ValidationProblem,
} from "../Errors.ts";

export const SharedRefusals = [
  Unauthenticated,
  Forbidden,
  NotFound,
  Conflict,
  Busy,
  ValidationProblem,
] as const;
