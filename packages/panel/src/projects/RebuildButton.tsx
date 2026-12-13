import type { ComponentProps } from "react";

import { useCreateBuild } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { navigate, paths } from "../navigation/router.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { rebuildOf } from "./buildView.ts";

/**
 * Starts a new build from a build's ref and arguments. Away from the Builds tab (`linked`), its
 * toast links there so the new build can be followed.
 */
export function RebuildButton({
  org,
  build,
  linked = false,
  onStarted,
  ...props
}: Omit<ComponentProps<typeof GatedButton>, "gate" | "onClick" | "loading"> & {
  readonly org: string;
  readonly build: Schemas["Build"];
  readonly linked?: boolean;
  readonly onStarted?: (id: string) => void;
}) {
  const project = build.projectId;
  const gate = useCapability({ action: "build.create", targets: { project } });
  const create = useCreateBuild(project, { quiet: true });
  const hint =
    Object.keys(build.args).length === 0
      ? "Rebuilds from the same ref."
      : "Rebuilds from the same ref and build arguments, including secrets.";
  return (
    <Tooltip content={gate.allowed ? hint : null}>
      <GatedButton
        gate={gate}
        size="sm"
        {...props}
        loading={create.isPending}
        onClick={() =>
          create.mutate(rebuildOf(build), {
            onSuccess: (accepted) => {
              if (accepted) onStarted?.(accepted.buildId);
              toast(
                "success",
                "Rebuild started",
                undefined,
                linked
                  ? {
                      label: "View builds",
                      onClick: () => navigate(paths.project(org, project, "builds")),
                    }
                  : undefined,
              );
            },
          })
        }
      >
        <Icon name="refresh" />
        Rebuild
      </GatedButton>
    </Tooltip>
  );
}
