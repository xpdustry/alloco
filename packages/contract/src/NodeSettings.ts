/** Bounds and defaults of the node settings, shared by the server, the CLI and the panel. */
export const NODE_SETTINGS_BOUNDS = {
  /** Wide: launch.json took any count, and an import must never prune what it kept. */
  keepSystemBackups: { minimum: 1, maximum: 100_000 },
  nodeName: { maxLength: 63 },
  otlpEndpoint: { maxLength: 2048 },
  otlpHeaders: { maxLength: 8192 },
  crowdsecUrl: { maxLength: 2048 },
  crowdsecKey: { maxLength: 512 },
  gatewayCpuMillis: { minimum: 100, maximum: 64_000 },
  gatewayMemoryMib: { minimum: 128, maximum: 65_536 },
} as const;

export const DEFAULT_NODE_SETTINGS = {
  logLevel: "info",
  keepSystemBackups: 7,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
} as const;
