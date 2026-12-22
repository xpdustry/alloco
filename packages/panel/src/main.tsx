import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { reloadOnMissingChunk } from "./api/build.ts";
import { createQueryClient } from "./api/queryClient.ts";
import { App } from "./App.tsx";
import { syncPalette } from "./ui/theme.ts";
import { watchViewport } from "./ui/viewport.ts";

import "./panel.css";

syncPalette();
reloadOnMissingChunk();

const root = document.querySelector("#root");
if (root === null) {
  throw new Error("index.html has no #root element.");
}

watchViewport();

createRoot(root).render(
  <StrictMode>
    {/* The node's CSP blocks inline <style> (style-src 'self'); index.css hides scrollbars instead. */}
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={createQueryClient()}>
        <App />
      </QueryClientProvider>
    </CSPProvider>
  </StrictMode>,
);
