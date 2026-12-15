import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { createQueryClient } from "./api/queryClient.ts";
import { App } from "./App.tsx";
import { syncPalette } from "./ui/theme.ts";

import "./panel.css";

syncPalette();

const root = document.querySelector("#root");
if (root === null) {
  throw new Error("index.html has no #root element.");
}

// A phone keyboard can shrink just the visual viewport. Keep portalled dialogs in its
// visible part, leaving pinch zoom to the browser. The listeners live with the document.
const view = window.visualViewport;
if (view) {
  const sizeDialogs = () => {
    const style = document.documentElement.style;
    if (view.scale !== 1 || view.height >= window.innerHeight) {
      style.removeProperty("--visible-top");
      style.removeProperty("--visible-height");
    } else {
      style.setProperty("--visible-top", `${view.offsetTop}px`);
      style.setProperty("--visible-height", `${view.height}px`);
    }
  };
  sizeDialogs();
  view.addEventListener("resize", sizeDialogs);
  view.addEventListener("scroll", sizeDialogs);
}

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
