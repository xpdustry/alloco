import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useCreateBuild } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Advanced } from "./Advanced.tsx";
import { BuildArgsEditor } from "./BuildArgsEditor.tsx";
import {
  buildCreateOf,
  buildFormProblems,
  EMPTY_BUILD,
  isBuildable,
  type BuildForm,
  type BuildProblems,
} from "./buildView.ts";

const PUBLIC = "";

const useGitIntegrations = (org: string) => {
  const gate = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const list = useQuery({ ...integrationsQuery(org), enabled: gate.allowed }).data?.integrations;
  return (list ?? []).filter((integration) => integration.kind === "git");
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
  const path =
    form.context.trim() === "" && form.dockerfile.trim() === ""
      ? "./Dockerfile"
      : `${form.context.trim() || "."}/${form.dockerfile.trim() || "Dockerfile"}`;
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
        hint="Directory used as the build context. Only . includes .git, its history and tags."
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
        hint="Path relative to the build context."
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

export function NewBuildDialog({
  org,
  project,
  onClose,
}: {
  readonly org: string;
  readonly project: string;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const create = useCreateBuild(project, { inline: true });
  const integrations = useGitIntegrations(org);
  const [form, setForm] = useState<BuildForm>(EMPTY_BUILD);
  const set = (key: TextField, value: string) => setForm({ ...form, [key]: value });
  const setArgs = (args: BuildForm["args"]) => setForm({ ...form, args });
  const problems = buildFormProblems(form);
  const buildable = isBuildable(problems);
  // An untouched repository is not yet wrong: the disabled Start build already says it is needed.
  const repositoryError = form.repository.trim() === "" ? null : problems.repository;
  return (
    <Dialog
      open
      onClose={onClose}
      title="New build"
      description="Build an image from a Git repository’s Dockerfile. Deploy it by creating a server."
      dismissible={!create.isPending}
      footer={
        <>
          <Button variant="ghost" disabled={create.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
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
      <form
        id={formId}
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (buildable) create.mutate(buildCreateOf(form), { onSuccess: onClose });
        }}
      >
        <Field
          label="Repository"
          className="sm:col-span-2"
          error={repositoryError}
          hint="Must be an https:// clone URL."
        >
          {(id, hint) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="https://github.com/acme/web"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={hint}
              aria-invalid={repositoryError !== null || undefined}
              value={form.repository}
              onChange={(event) => set("repository", event.target.value)}
            />
          )}
        </Field>
        <Field label="Branch, tag, or commit" error={problems.ref}>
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
        <Field label="Access">
          {(id) => (
            <Select
              id={id}
              value={form.integration}
              onValueChange={(next) => set("integration", next)}
              options={[
                { value: PUBLIC, label: "Public repository" },
                ...integrations.map((integration) => ({
                  value: integration.id,
                  label: `${integration.name} (${integration.address})`,
                })),
              ]}
            />
          )}
        </Field>
        <Paths form={form} problems={problems} set={set} setArgs={setArgs} />
        <ProblemBanner error={create.error} className="sm:col-span-2" />
      </form>
    </Dialog>
  );
}
