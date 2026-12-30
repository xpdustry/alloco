import { DevToolsVite } from "@effect/ui-devtools/node";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type ProxyOptions } from "vite";

import { pureCalls } from "./scripts/pureCalls.ts";

const NODE = "http://127.0.0.1:4180";
const DEV_PORT = 5173;
const CONTRACT = /\/packages\/contract\/src\//u;
const DEV_ORIGINS = new Set([`http://127.0.0.1:${DEV_PORT}`, `http://localhost:${DEV_PORT}`]);

const rewriteDevOrigin: ProxyOptions["configure"] = (proxy) => {
  const apply = (
    proxyReq: { setHeader: (name: string, value: string) => void },
    req: { headers: { origin?: string | undefined } },
  ) => {
    const incoming = req.headers.origin;
    if (incoming !== undefined && DEV_ORIGINS.has(incoming)) proxyReq.setHeader("origin", NODE);
  };
  proxy.on("proxyReq", apply);
  proxy.on("proxyReqWs", apply);
};

export default defineConfig({
  plugins: [DevToolsVite.plugin(), tailwindcss(), pureCalls(CONTRACT)],
  server: {
    host: "127.0.0.1",
    port: DEV_PORT,
    strictPort: true,
    proxy: {
      "/api": { target: NODE, changeOrigin: true, configure: rewriteDevOrigin, ws: true },
    },
  },
  build: {
    // The node's CSP is `font-src 'self'`, which refuses inlined `data:` fonts.
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "vendor", test: /node_modules/u, tags: ["$initial"] }],
        },
      },
      treeshake: {
        moduleSideEffects: [{ test: CONTRACT, sideEffects: false }],
      },
    },
  },
});
