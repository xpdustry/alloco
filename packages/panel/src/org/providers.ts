import type { Schemas } from "../api/client.ts";
import type { DotTone } from "../ui/StatusDot.tsx";

type Kind = Schemas["IntegrationKind"];

export interface Provider {
  readonly kind: Kind;
  readonly name: string;
  readonly purpose: string;
  /** What one integration of this kind connects, counted on the card, and its plural. */
  readonly noun: string;
  readonly plural: string;
}

export const PROVIDERS: ReadonlyArray<Provider> = [
  {
    kind: "cloudflare",
    name: "Cloudflare DNS",
    purpose: "DNS records and certificates.",
    noun: "zone",
    plural: "zones",
  },
  {
    kind: "git",
    name: "Git",
    purpose: "Private repositories for builds.",
    noun: "account",
    plural: "accounts",
  },
  {
    kind: "s3",
    name: "S3 storage",
    purpose: "Off-node volume backups.",
    noun: "destination",
    plural: "destinations",
  },
  {
    kind: "registry",
    name: "Image registry",
    purpose: "Private container images.",
    noun: "registry",
    plural: "registries",
  },
];

export const PLANNED: ReadonlyArray<{ readonly name: string; readonly purpose: string }> = [
  { name: "OIDC sign-in", purpose: "External identity providers." },
];

export interface ProviderState {
  readonly connected: number;
  readonly label: string;
  readonly tone: DotTone;
}

const counted = (count: number, provider: Provider) =>
  `${count} ${count === 1 ? provider.noun : provider.plural}`;

/** One provider card's state line, from the organisation's integrations of its kind. */
export const providerState = (
  provider: Provider,
  integrations: ReadonlyArray<Pick<Schemas["Integration"], "kind" | "hasCredential">>,
): ProviderState => {
  const mine = integrations.filter((each) => each.kind === provider.kind);
  if (mine.length === 0) return { connected: 0, label: "Not connected", tone: "idle" };
  const missing = mine.filter((each) => !each.hasCredential).length;
  const connected = `${counted(mine.length, provider)} connected`;
  return missing === 0
    ? { connected: mine.length, label: connected, tone: "ok" }
    : { connected: mine.length, label: `${connected}, ${missing} missing a secret`, tone: "warn" };
};
