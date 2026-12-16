/**
 * The gateway container's CPU and memory limits: node settings that apply on restart. `variable`
 * is the env `launch.json` set them in before, read once to import them.
 */
import { System } from "@alloco/contract";

export interface Limit {
  readonly variable: string;
  readonly minimum: number;
  readonly maximum: number;
  readonly fallback: number;
}

export const CPU_MILLIS: Limit = {
  variable: "ALLOCO_GATEWAY_CPU_MILLIS",
  ...System.NODE_SETTINGS_BOUNDS.gatewayCpuMillis,
  fallback: System.DEFAULT_NODE_SETTINGS.gatewayCpuMillis,
};

export const MEMORY_MIB: Limit = {
  variable: "ALLOCO_GATEWAY_MEMORY_MIB",
  ...System.NODE_SETTINGS_BOUNDS.gatewayMemoryMib,
  fallback: System.DEFAULT_NODE_SETTINGS.gatewayMemoryMib,
};
