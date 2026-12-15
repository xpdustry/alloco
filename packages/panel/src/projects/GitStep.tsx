import { GitBranch } from "lucide-react";

import { isDeployable } from "../api/builds.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Toolbar } from "../ui/Toolbar.tsx";
import { BUILD_STATES, failureReason, sourceName } from "./buildView.ts";
import { BuildFields, type useBuildForm } from "./NewBuildDialog.tsx";

type Build = Schemas["Build"];

const recentRepositories = (builds: ReadonlyArray<Build>) => {
  const latest = new Map<string, Build>();
  for (const build of builds) {
    const previous = latest.get(build.repository);
    if (!previous || previous.createdAt < build.createdAt) latest.set(build.repository, build);
  }
  return [...latest.values()];
};

function BuildStatus({ build }: { readonly build: Build | undefined }) {
  if (!build) return <>Build submitted. Check the project’s builds for its status.</>;
  if (build.state === "succeeded" && !build.imageAvailable)
    return <>The built image is no longer available.</>;
  const state = BUILD_STATES[build.state];
  return <Badge tone={state.tone}>{isDeployable(build) ? "Image ready" : state.label}</Badge>;
}

export function GitStep({
  org,
  project,
  builds,
  editor,
  onBack,
  onPick,
}: {
  readonly org: string;
  readonly project: string;
  readonly editor: ReturnType<typeof useBuildForm>;
  readonly builds: ReadonlyArray<Build>;
  readonly onBack: () => void;
  readonly onPick: (build: Build) => void;
}) {
  const started = editor.create.data?.buildId;
  const build = builds.find((each) => each.id === started);
  const pending = editor.create.isPending;

  return (
    <>
      <div className="wizard-fields">
        {!editor.create.isSuccess ? (
          <BuildFields editor={editor} repositories={recentRepositories(builds)} />
        ) : (
          <div className="grid gap-3 text-sm wrap-anywhere">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  {sourceName(editor.create.variables?.repository ?? editor.form.repository)}
                </p>
                <p className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
                  <GitBranch aria-hidden className="size-3.5 shrink-0" />
                  {editor.form.ref}
                </p>
              </div>
              <span role="status">
                <BuildStatus build={build} />
              </span>
            </div>
            {build?.error ? (
              <p className="text-destructive-foreground">{failureReason(build.error)}</p>
            ) : null}
            <Toolbar className="gap-3">
              <Button size="toolbar" onClick={editor.create.reset}>
                Edit build
              </Button>
              <Link
                to={paths.project(org, project, "builds")}
                className="touch-target w-fit rounded text-brand focus-ring hover:underline"
              >
                View project builds
              </Link>
            </Toolbar>
          </div>
        )}
      </div>
      <div className="wizard-footer">
        <Button
          variant="ghost"
          className="-ml-2 max-md:min-h-11"
          disabled={pending}
          onClick={onBack}
        >
          <Icon name="chevronLeft" />
          Back
        </Button>
        {!editor.create.isSuccess ? (
          <Button
            variant="default"
            className="ml-auto max-md:min-h-11 max-md:flex-1"
            form={editor.formId}
            type="submit"
            disabled={!editor.buildable}
            loading={pending}
          >
            Start build
          </Button>
        ) : build && isDeployable(build) ? (
          <Button
            variant="default"
            className="ml-auto max-md:min-h-11 max-md:flex-1"
            onClick={() => onPick(build)}
          >
            Use build
          </Button>
        ) : null}
      </div>
    </>
  );
}
