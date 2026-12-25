import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";

export const layer = BunHttpClient.layerOptions({
  redirect: "manual",
  decompress: false,
  timeout: false,
});
