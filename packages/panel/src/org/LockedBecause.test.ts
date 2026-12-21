import { describe, expect, it } from "vitest";

import type { Capability } from "../api/capabilities.ts";
import { refusedIn } from "./LockedBecause.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";

type Missing = NonNullable<Extract<Capability, { readonly state: "denied" }>["missing"]>;

const denied = (reason: string, missing: Missing): Capability => ({
  state: "denied",
  allowed: false,
  reason,
  missing,
});

describe("refusedIn", () => {
  it("says a refusal naming no permission as the node put it, rather than drop it", () => {
    const refusals = refusedIn([
      denied("Only a member of xpdustry can do this.", [
        { kind: "membership", scope: `org:${ORG}` },
      ]),
      denied("Only a person can do this.", [{ kind: "person" }]),
      denied("Missing rights.", [
        { kind: "permission", permission: "files.read", scope: `org:${ORG}` },
      ]),
      denied("Not allowed.", []),
    ]);
    expect(refusals).toEqual({
      places: [`org:${ORG}`],
      others: [
        "Only a member of xpdustry can do this.",
        "Only a person can do this.",
        "Not allowed.",
      ],
    });
  });
});
