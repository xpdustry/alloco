import "../index.css";
import "../styles/palettes.css";
import "./playground.css";
import "./mobile.css";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Playground } from "./Playground.tsx";

const root = document.querySelector("#root");
if (!root) throw new Error("Missing playground root");
createRoot(root).render(
  <StrictMode>
    <CSPProvider disableStyleElements>
      <TooltipProvider>
        <Playground />
      </TooltipProvider>
    </CSPProvider>
  </StrictMode>,
);
