import type { Schemas } from "../api/client.ts";
import type { Brand } from "../ui/BrandIcons.tsx";

type Kind = Schemas["IntegrationKind"];

/** The host an integration's address names: a URL's, or the address itself for a bare host. */
const hostOf = (address: string) => {
  const trimmed = address.trim().toLowerCase();
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname;
  } catch {
    return trimmed;
  }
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

/**
 * The service an integration connects to, by its kind and address: Cloudflare for a zone, the
 * forge or registry the address names, or the protocol's own mark. S3 storage has none of its own,
 * so an endpoint of no known provider gets `null`.
 */
export const brandOf = (kind: Kind, address: string): Brand | null => {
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

/** The mark on a provider's Add button, before any address names a service. */
export const PROVIDER_BRANDS: Readonly<Record<Kind, Brand | null>> = {
  cloudflare: "cloudflare",
  discord: "discord",
  git: "git",
  s3: null,
  registry: "oci",
};
