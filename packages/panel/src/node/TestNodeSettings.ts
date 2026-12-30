import type { System } from "@alloco/contract";

export const testNodeSettings = (
  changes: Partial<System.NodeSettings> = {},
): System.NodeSettings => ({
  logLevel: "info",
  keepSystemBackups: 7,
  systemBackupS3: null,
  crowdsec: null,
  nodeName: null,
  hostName: "host-1",
  otlpEndpoint: null,
  hasOtlpHeaders: true,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
  pendingRestart: [],
  restart: { supported: true, unsupportedReason: null },
  host: { cpuMillis: 8000, memoryMib: 16_384 },
  revision: 3,
  ...changes,
});
