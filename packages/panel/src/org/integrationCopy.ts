import type { Gateway } from "@alloco/contract";

import { type IconName } from "../ui/Icons.ts";
import type { Brand } from "./BrandIcon.ts";

interface IntegrationCopy {
  readonly description: string;
  readonly address: { readonly label: string; readonly hint: string; readonly placeholder: string };
  readonly secret: { readonly label: string; readonly create: string; readonly keep: string };
  readonly missing: string;
  readonly addSecret: string;
  readonly removed: string;
  readonly inUse: string;
}

export const INTEGRATION_COPY: Readonly<Record<Gateway.IntegrationKind, IntegrationCopy>> = {
  cloudflare: {
    description: "Manage DNS records and issue certificates, including wildcards.",
    address: {
      label: "Zone",
      hint: "Use the zone name, without a protocol or path.",
      placeholder: "example.com",
    },
    secret: {
      label: "API token",
      keep: "Leave blank to keep the current token.",
      create: "Grant Zone Read and DNS Edit for this zone. Alloco checks the token when you save.",
    },
    missing: "Missing token. alloco cannot manage DNS for this zone.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted, and alloco will no longer issue certificates or keep DNS records in this zone. Removal is blocked while any domain or domain name still uses it.",
    inUse:
      "First, in each server's Network tab, set its domains in this zone to no integration (or release them) and remove its domain names. The records alloco created go on their own shortly after.",
  },
  git: {
    description: "Fetch private repositories under this URL prefix during builds.",
    address: {
      label: "Address",
      hint: "Base https:// URL prefix for repositories accessible with this token.",
      placeholder: "https://github.com/your-org",
    },
    secret: {
      label: "Access token",
      keep: "Leave blank to keep the current token.",
      create:
        "Use a read-only token. If the host needs a username, enter username:token. For GitLab use oauth2:token.",
    },
    missing: "Missing token. Builds cannot fetch private repositories.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted, and builds will no longer be able to fetch private repositories under this address.",
    inUse: "Remove what uses it first.",
  },
  s3: {
    description:
      "Store volume backups in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Garage).",
    address: {
      label: "Endpoint",
      hint: "Origin URL without a path. Configure the bucket and prefix on each backup policy.",
      placeholder: "https://s3.eu-west-1.amazonaws.com",
    },
    secret: {
      label: "Secret access key",
      keep: "Leave blank to keep the current secret key.",
      create: "Use the secret paired with the access key ID.",
    },
    missing: "Missing secret key. Backups cannot reach this store.",
    addSecret: "Add secret key",
    removed:
      "The stored secret key will be permanently deleted. Removal is blocked while any backup policy or stored backup references it.",
    inUse: "Point its backup policies at another store and delete the backups kept in it first.",
  },
  registry: {
    description: "Pull private images for servers in this organisation.",
    address: {
      label: "Registry",
      hint: "Registry host as used in image names, e.g. ghcr.io, registry.example.com:5000, or docker.io for Docker Hub.",
      placeholder: "ghcr.io",
    },
    secret: {
      label: "Access token",
      keep: "Leave blank to keep the current token.",
      create: "Use a read-only token with permission to pull images.",
    },
    missing: "Missing token. Private images from this registry cannot be pulled.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted. Servers keep running what they pulled, but new deploys and redeploys of private images from this registry will be refused.",
    inUse: "Remove what uses it first.",
  },
  discord: {
    description:
      "Post this organisation's problems to a Discord channel, one message each, updated as it changes.",
    address: { label: "Webhook", hint: "", placeholder: "" },
    secret: {
      label: "Webhook URL",
      keep: "Leave blank to keep the current webhook.",
      create:
        "In Discord, open the channel's settings, then Integrations › Webhooks › Copy Webhook URL. Only its ID is shown after saving.",
    },
    missing: "Missing webhook URL. Nothing is posted.",
    addSecret: "Add webhook URL",
    removed:
      "The stored webhook URL will be permanently deleted, and alloco will stop posting to this channel. Messages already posted stay.",
    inUse: "Remove what uses it first.",
  },
};

const hostOf = (address: string) => {
  const trimmed = address.trim().toLowerCase();
  const url = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  return URL.parse(url)?.hostname ?? trimmed;
};

const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

const forge = (host: string): Brand | null => {
  if (within(host, "github.com") || host === "ghcr.io") return "github";
  if (within(host, "gitlab.com") || host.startsWith("gitlab.")) return "gitlab";
  if (within(host, "codeberg.org")) return "codeberg";
  return null;
};

const DOCKER_HUB = [
  "docker.io",
  "registry-1.docker.io",
  "index.docker.io",
  "registry.hub.docker.com",
];

export const brandOf = (kind: Gateway.IntegrationKind, address: string): Brand | null => {
  const host = hostOf(address);
  switch (kind) {
    case "discord":
      return "discord";
    case "cloudflare":
      return "cloudflare";
    case "git":
      return forge(host) ?? "git";
    case "registry":
      return DOCKER_HUB.includes(host) ? "docker" : (forge(host) ?? "oci");
    case "s3":
      if (within(host, "r2.cloudflarestorage.com")) return "cloudflare";
      if (within(host, "backblazeb2.com")) return "backblaze";
      return host.split(".").includes("minio") ? "minio" : null;
  }
};

export interface IntegrationProvider {
  readonly kind: Gateway.IntegrationKind;
  readonly name: string;
  readonly purpose: string;
  readonly noun: string;
  readonly plural: string;
  readonly brand: Brand | null;
  readonly icon: IconName;
  readonly placeholder: string;
}

export const INTEGRATION_PROVIDERS: ReadonlyArray<IntegrationProvider> = [
  {
    kind: "cloudflare",
    name: "Cloudflare DNS",
    purpose: "DNS records and certificates.",
    noun: "zone",
    plural: "zones",
    brand: "cloudflare",
    icon: "globe",
    placeholder: "Main zone",
  },
  {
    kind: "git",
    name: "Git",
    purpose: "Private repositories for builds.",
    noun: "account",
    plural: "accounts",
    brand: "git",
    icon: "link",
    placeholder: "Company repositories",
  },
  {
    kind: "s3",
    name: "S3 storage",
    purpose: "Off-node volume backups.",
    noun: "destination",
    plural: "destinations",
    brand: null,
    icon: "archive",
    placeholder: "Backups",
  },
  {
    kind: "registry",
    name: "Image registry",
    purpose: "Private container images.",
    noun: "registry",
    plural: "registries",
    brand: "oci",
    icon: "package",
    placeholder: "GitHub Packages",
  },
  {
    kind: "discord",
    name: "Discord",
    purpose: "Problems posted to a channel.",
    noun: "channel",
    plural: "channels",
    brand: "discord",
    icon: "bell",
    placeholder: "Alerts channel",
  },
];

export const providerState = (
  { kind, noun, plural }: IntegrationProvider,
  integrations: ReadonlyArray<Pick<Gateway.Integration, "kind" | "hasCredential">>,
) => {
  const mine = integrations.filter((each) => each.kind === kind);
  if (mine.length === 0) return { label: "Not connected", warn: false };
  const missing = mine.filter((each) => !each.hasCredential).length;
  const connected = `${mine.length} ${mine.length === 1 ? noun : plural} connected`;
  return missing === 0
    ? { label: connected, warn: false }
    : { label: `${connected}, ${missing} missing a secret`, warn: true };
};
