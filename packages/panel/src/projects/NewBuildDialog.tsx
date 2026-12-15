import { useQuery } from "@tanstack/react-query";
import { Globe, KeyRound } from "lucide-react";
import { useId, useState } from "react";

import { useCreateBuild } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Advanced } from "./Advanced.tsx";
import { BuildArgsEditor } from "./BuildArgsEditor.tsx";
import {
  buildCreateOf,
  buildFormProblems,
  EMPTY_BUILD,
  isBuildable,
  repoLabel,
  type BuildForm,
  type BuildProblems,
} from "./buildView.ts";

const PUBLIC = "";

const useGitIntegrations = (org: string, enabled: boolean) => {
  const gate = useCapability(
    enabled ? { action: "network.read", targets: { scope: `org:${org}` } } : null,
  );
  const list = useQuery({ ...integrationsQuery(org), enabled: enabled && gate.allowed });
  return {
    // oxlint-disable-next-line alloco/no-empty-query-fallback -- public builds work without integrations. Show a failed read separately.
    available: (list.data?.integrations ?? []).filter((integration) => integration.kind === "git"),
    failed: gate.state === "failed" || (gate.allowed && list.isError && list.data === undefined),
  };
};

type TextField = Exclude<keyof BuildForm, "args">;

function Paths({
  form,
  problems,
  set,
  setArgs,
}: {
  readonly form: BuildForm;
  readonly problems: BuildProblems;
  readonly set: (key: TextField, value: string) => void;
  readonly setArgs: (args: BuildForm["args"]) => void;
}) {
  const path = `${form.context.trim().replace(/\/$/u, "") || "."}/${form.dockerfile.trim() || "Dockerfile"}`;
  const named = form.args.filter((arg) => arg.name.trim() !== "").length;
  const summary = named === 0 ? path : `${path}, ${named} argument${named === 1 ? "" : "s"}`;
  return (
    <Advanced
      summary={summary}
      className="sm:col-span-2"
      invalid={
        problems.context !== null ||
        problems.dockerfile !== null ||
        problems.args.some((problem) => problem !== null)
      }
    >
      <Field
        label="Context"
        className="sm:col-span-3"
        error={problems.context}
        hint={
          <>
            Use the repository root (<code>.</code>) to include Git history and tags.
          </>
        }
      >
        {(id, hint) => (
          <Input
            id={id}
            className="font-mono"
            placeholder="."
            aria-describedby={hint}
            aria-invalid={problems.context !== null || undefined}
            value={form.context}
            onChange={(event) => set("context", event.target.value)}
          />
        )}
      </Field>
      <Field
        label="Dockerfile"
        className="sm:col-span-3"
        error={problems.dockerfile}
        hint="Relative to the context directory."
      >
        {(id, hint) => (
          <Input
            id={id}
            className="font-mono"
            placeholder="Dockerfile"
            aria-describedby={hint}
            aria-invalid={problems.dockerfile !== null || undefined}
            value={form.dockerfile}
            onChange={(event) => set("dockerfile", event.target.value)}
          />
        )}
      </Field>
      <BuildArgsEditor args={form.args} problems={problems.args} onChange={setArgs} />
    </Advanced>
  );
}

export const useBuildForm = (org: string, project: string, inlineStep?: boolean) => {
  const formId = useId();
  const create = useCreateBuild(project, { inline: true, quiet: inlineStep !== undefined });
  const { available: integrations, failed } = useGitIntegrations(org, inlineStep ?? true);
  const [form, setForm] = useState<BuildForm>(EMPTY_BUILD);
  const set = (key: TextField, value: string) => setForm({ ...form, [key]: value });
  const setArgs = (args: BuildForm["args"]) => setForm({ ...form, args });
  const problems = buildFormProblems(form);
  const missing =
    form.integration !== PUBLIC && !integrations.some((item) => item.id === form.integration);
  const showAccess = integrations.length > 0 || missing;
  const buildable = isBuildable(problems) && !missing;
  // An untouched repository is not yet wrong: the disabled Start build already says it is needed.
  const repositoryError = form.repository.trim() === "" ? null : problems.repository;
  return {
    formId,
    selectRepository: (build: Schemas["Build"]) => {
      // Only carry over source settings. A new build never inherits another repository's secrets.
      setForm({
        ...EMPTY_BUILD,
        repository: build.repository,
        ref: build.ref,
        context: build.context,
        dockerfile: build.dockerfile,
        integration: build.integrationId ?? PUBLIC,
      });
    },
    reset: () => {
      setForm(EMPTY_BUILD);
      create.reset();
    },
    create,
    form,
    set,
    setArgs,
    problems,
    missing,
    showAccess,
    buildable,
    repositoryError,
    integrations,
    failed,
  };
};

export function BuildFields({
  editor,
  onStarted,
  repositories = [],
}: {
  readonly editor: ReturnType<typeof useBuildForm>;
  readonly onStarted?: (id: string | undefined) => void;
  readonly repositories?: ReadonlyArray<Schemas["Build"]>;
}) {
  const {
    formId,
    create,
    form,
    set,
    setArgs,
    problems,
    missing,
    showAccess,
    buildable,
    repositoryError,
    integrations,
    failed,
  } = editor;
  return (
    <form
      id={formId}
      autoCapitalize="none"
      autoCorrect="off"
      className="grid gap-4 sm:grid-cols-2 max-md:[&_[data-slot=input-group]]:min-h-10 max-md:[&_[data-slot=input]]:min-h-10"
      onSubmit={(event) => {
        event.preventDefault();
        if (!buildable || create.isPending) return;
        create.mutate(buildCreateOf(form), {
          onSuccess: (accepted) => {
            onStarted?.(accepted?.buildId);
          },
        });
      }}
    >
      <fieldset disabled={create.isPending} className="contents">
        {repositories.length > 0 ? (
          <Menu
            toolbar
            className="justify-self-start sm:col-span-2"
            label="Recent repositories"
            trigger="Recent repositories"
            entries={repositories.map((build) => ({
              key: build.repository,
              label: repoLabel(build.repository),
              current: build.repository === form.repository,
              onSelect: () => editor.selectRepository(build),
            }))}
          />
        ) : null}
        <Field
          label={showAccess ? "Repository" : "Public repository"}
          className="sm:col-span-2"
          error={repositoryError}
        >
          {(id, hint) => (
            <Input
              id={id}
              className="font-mono"
              data-autofocus
              placeholder="https://host/org/repo"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={hint}
              aria-invalid={repositoryError !== null || undefined}
              value={form.repository}
              onChange={(event) => set("repository", event.target.value)}
            />
          )}
        </Field>
        <Field
          label="Branch, tag, or commit"
          className={showAccess ? undefined : "sm:col-span-2"}
          error={problems.ref}
        >
          {(id, hint) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="main"
              spellCheck={false}
              aria-describedby={hint}
              aria-invalid={problems.ref !== null || undefined}
              value={form.ref}
              onChange={(event) => set("ref", event.target.value)}
            />
          )}
        </Field>
        {showAccess ? (
          <Field label="Access" error={missing ? "Choose an available Git integration." : null}>
            {(id, hint) => (
              <Select
                aria-invalid={missing || undefined}
                aria-describedby={hint}
                placeholder="Choose access"
                id={id}
                value={form.integration}
                onValueChange={(next) => set("integration", next)}
                options={[
                  { value: PUBLIC, label: "Public repository", icon: Globe },
                  ...integrations.map((integration) => ({
                    icon: KeyRound,
                    value: integration.id,
                    label: `${integration.name} (${integration.address})`,
                  })),
                ]}
              />
            )}
          </Field>
        ) : null}
        {failed ? (
          <p role="status" className="text-xs text-warning-foreground sm:col-span-2">
            Couldn’t load Git integrations for private repositories.
          </p>
        ) : null}
        <Paths form={form} problems={problems} set={set} setArgs={setArgs} />
      </fieldset>
      <ProblemBanner error={create.error} className="sm:col-span-2" />
    </form>
  );
}

export function NewBuildDialog({
  org,
  project,
  onClose,
  onStarted,
}: {
  readonly org: string;
  readonly project: string;
  readonly onClose: () => void;
  readonly onStarted?: (id: string) => void;
}) {
  const editor = useBuildForm(org, project);
  const { formId, create, buildable } = editor;
  return (
    <Dialog
      open
      onClose={onClose}
      title="New build"
      dismissible={!create.isPending}
      footer={
        <>
          <Button
            variant="ghost"
            className="pointer-coarse:h-11"
            disabled={create.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="default"
            className="pointer-coarse:h-11"
            type="submit"
            form={formId}
            loading={create.isPending}
            disabled={!buildable}
          >
            Start build
          </Button>
        </>
      }
    >
      <BuildFields
        editor={editor}
        onStarted={(id) => {
          onClose();
          if (id) onStarted?.(id);
        }}
      />
    </Dialog>
  );
}
