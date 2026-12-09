import { describe, expect, it } from "vitest";

import { PROVIDERS, providerState } from "./providers.ts";

const [cloudflare, git, s3] = PROVIDERS;

describe("providerState", () => {
  it("says a provider without integrations is not connected", () => {
    expect(cloudflare && providerState(cloudflare, [])).toEqual({
      connected: 0,
      label: "Not connected",
      tone: "idle",
    });
  });

  it("counts only the integrations of its own kind", () => {
    const list = [
      { kind: "cloudflare", hasCredential: true },
      { kind: "cloudflare", hasCredential: true },
      { kind: "git", hasCredential: true },
    ] as const;
    expect(cloudflare && providerState(cloudflare, list).label).toBe("2 zones connected");
    expect(git && providerState(git, list).label).toBe("1 account connected");
    expect(s3 && providerState(s3, list).label).toBe("Not connected");
  });

  it("warns when one of them lost its secret", () => {
    const list = [
      { kind: "s3", hasCredential: true },
      { kind: "s3", hasCredential: false },
    ] as const;
    expect(s3 && providerState(s3, list)).toEqual({
      connected: 2,
      label: "2 destinations connected, 1 missing a secret",
      tone: "warn",
    });
  });
});
