import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import { EmptyState } from "./EmptyState.tsx";
import { ProblemBanner } from "./ProblemBanner.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

/** Renders children only after the capability check succeeds so denied views never fire child queries. */
export function GatedPane({
  gate,
  children,
}: {
  readonly gate: Capability;
  readonly children: () => ReactNode;
}) {
  switch (gate.state) {
    case "allowed":
      return children();
    case "denied":
      return (
        <EmptyState icon="lock" title="Access restricted">
          {gate.reason}
        </EmptyState>
      );
    case "checking":
      return (
        <div className="grid place-items-center p-6">
          <Spinner className="text-muted-foreground" />
        </div>
      );
    case "failed":
      return (
        <ProblemBanner
          title="Could not check your permissions"
          error={gate.error}
          onRetry={gate.retry}
          raised={false}
        />
      );
  }
}
