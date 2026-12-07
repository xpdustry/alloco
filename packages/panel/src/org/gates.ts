import { ALLOWED, type Capability } from "../api/capabilities.ts";

export const allOf = (gates: ReadonlyArray<Capability>): Capability =>
  gates.find((gate) => !gate.allowed) ?? ALLOWED;
