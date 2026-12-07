export type Device = "desktop" | "mobile" | "cli" | "unknown";

export interface ParsedUserAgent {
  readonly label: string;
  readonly device: Device;
}

type Rule<A> = readonly [pattern: RegExp, value: A];

/** Order matters: match CLI tools before browsers, and specific browsers before the engines they spoof. */
const CLIENTS: ReadonlyArray<Rule<string>> = [
  [/^alloco(?:-cli)?\b/i, "alloco CLI"],
  [/^curl\//i, "curl"],
  [/^Wget\//i, "Wget"],
  [/^HTTPie\//i, "HTTPie"],
  [/^node\b/i, "Node.js"],
];

const BROWSERS: ReadonlyArray<Rule<string>> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\b(?:OPR|OPiOS)\//, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\bChromium\//, "Chromium"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];

/** Order matters: iOS/iPadOS report Mac OS X and Android reports Linux, so match specific OSes first. */
const SYSTEMS: ReadonlyArray<Rule<readonly [name: string, device: Device]>> = [
  [/\b(?:iPhone|iPod)\b/, ["iOS", "mobile"]],
  [/\biPad\b/, ["iPadOS", "mobile"]],
  [/\bAndroid\b/, ["Android", "mobile"]],
  [/\bCrOS\b/, ["ChromeOS", "desktop"]],
  [/\bWindows\b/, ["Windows", "desktop"]],
  [/\b(?:Macintosh|Mac OS X)\b/, ["macOS", "desktop"]],
  [/\bLinux\b/, ["Linux", "desktop"]],
];

const match = <A>(rules: ReadonlyArray<Rule<A>>, ua: string) =>
  rules.find(([pattern]) => pattern.test(ua))?.[1];

const UNKNOWN: ParsedUserAgent = { label: "Unknown browser", device: "unknown" };

export const parseUserAgent = (ua: string | null): ParsedUserAgent => {
  const trimmed = ua?.trim() ?? "";
  if (trimmed === "") return UNKNOWN;
  const client = match(CLIENTS, trimmed);
  if (client !== undefined) return { label: client, device: "cli" };
  const browser = match(BROWSERS, trimmed) ?? "Unknown browser";
  const [system, device = "unknown"] = match(SYSTEMS, trimmed) ?? [];
  return { label: system === undefined ? browser : `${browser} on ${system}`, device };
};
