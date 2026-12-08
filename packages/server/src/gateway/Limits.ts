/** The gateway container's CPU and memory limits: read at boot, checked by `alloco install`. */
export interface Limit {
  readonly variable: string;
  readonly minimum: number;
  readonly maximum: number;
  readonly fallback: number;
}

export const CPU_MILLIS: Limit = {
  variable: "ALLOCO_GATEWAY_CPU_MILLIS",
  minimum: 100,
  maximum: 64_000,
  fallback: 2000,
};

export const MEMORY_MIB: Limit = {
  variable: "ALLOCO_GATEWAY_MEMORY_MIB",
  minimum: 128,
  maximum: 65_536,
  fallback: 1024,
};

/** Whether `text` is a whole number `limit` allows. */
export const allows = (limit: Limit, text: string) =>
  /^\d+$/u.test(text) && Number(text) >= limit.minimum && Number(text) <= limit.maximum;
