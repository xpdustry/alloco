import * as NodeURL from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const server = "http://127.0.0.1:4180";
const DEV_PORT = 5173;
const DEV_ORIGINS = new Set([`http://127.0.0.1:${DEV_PORT}`, `http://localhost:${DEV_PORT}`]);

/**
 * The node admits only its own `Host` and origin. Rewrite `Origin` solely for requests actually
 * coming from this Vite dev server so another loopback page cannot ride the proxy across ports
 * (including on WebSocket upgrades, which bypass Vite's HTTP middleware).
 */
const rewriteDevOrigin: ProxyOptions["configure"] = (proxy) => {
  const apply = (
    proxyReq: { setHeader: (name: string, value: string) => void },
    req: { headers: { origin?: string | undefined } },
  ) => {
    const incoming = req.headers.origin;
    if (incoming !== undefined && DEV_ORIGINS.has(incoming)) {
      proxyReq.setHeader("origin", server);
    }
  };
  proxy.on("proxyReq", apply);
  proxy.on("proxyReqWs", apply);
};

const toNode: ProxyOptions = { target: server, changeOrigin: true, configure: rewriteDevOrigin };

export default defineConfig({
  plugins: [react({ compiler: true }), tailwindcss()],
  resolve: {
    alias: {
      "@": NodeURL.fileURLToPath(new URL("src", import.meta.url)),
      clsx: "cn",
    },
  },
  server: {
    host: "127.0.0.1",
    port: DEV_PORT,
    strictPort: true,
    proxy: { "/v1": { ...toNode, ws: true }, "/openapi.json": toNode },
  },
  preview: { host: "127.0.0.1" },
  // The node's CSP admits fonts from 'self' only (`font-src 'self'`), never as inlined `data:` URLs.
  build: {
    assetsInlineLimit: (file) => (/\.woff2?$/u.test(file) ? false : undefined),
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "react", test: /\/node_modules\/(?:react|react-dom|scheduler)\//u }],
        },
      },
    },
  },
});
