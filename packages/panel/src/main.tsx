import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { reloadOnMissingChunk } from "./api/build.ts";
import { healthzQuery } from "./api/client.ts";
import { createQueryClient } from "./api/queryClient.ts";
import { App } from "./App.tsx";
import { watchInstall } from "./navigation/install.ts";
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
watchInstall();

const client = createQueryClient();
// Notes the build this page came with now: a phone shows nothing that reads it, and would take the
// next build's, met after an update, for its own instead of reloading into it.
void client.prefetchQuery(healthzQuery);

createRoot(root).render(
  <StrictMode>
    {/* The node's CSP blocks inline <style> (style-src 'self'); index.css hides scrollbars instead. */}
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </CSPProvider>
  </StrictMode>,
);
