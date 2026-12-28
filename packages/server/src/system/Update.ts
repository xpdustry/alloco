import type { Role } from "./UpdateRecord.ts";

export const direction = (boots: Role, accepted: boolean, back: boolean) => {
  if (boots === "previous") return "previous";
  if (accepted) return "accepted";
  return back ? "previous" : "candidate";
};
