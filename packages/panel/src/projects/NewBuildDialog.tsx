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
import { buildCreateOf, buildFormProblem, EMPTY_BUILD, type BuildForm } from "./buildView.ts";

const PUBLIC = "";

const useGitIntegrations = (org: string) => {
  const gate = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const list = useQuery({ ...integrationsQuery(org), enabled: gate.allowed }).data?.integrations;
  return (list ?? []).filter((integration) => integration.kind === "git");
};

function Paths({
  form,
  set,
}: {
  readonly form: BuildForm;
  readonly set: (key: keyof BuildForm, value: string) => void;
}) {
  const summary =
    form.context.trim() === "" && form.dockerfile.trim() === ""
      ? "./Dockerfile"
      : `${form.context.trim() || "."}/${form.dockerfile.trim() || "Dockerfile"}`;
  return (
    <Advanced summary={summary} className="sm:col-span-2">
      <Field
        label="Context"
        className="sm:col-span-3"
        hint="Directory used as the build context. Only . includes .git, its history and tags."
      >
        {(id, hint) => (
          <Input
            id={id}
            className="font-mono"
            placeholder="."
            aria-describedby={hint}
            value={form.context}
            onChange={(event) => set("context", event.target.value)}
          />
        )}
      </Field>
      <Field
        label="Dockerfile"
        className="sm:col-span-3"
        hint="Path relative to the build context."
      >
        {(id, hint) => (
          <Input
            id={id}
            className="font-mono"
            placeholder="Dockerfile"
            aria-describedby={hint}
            value={form.dockerfile}
            onChange={(event) => set("dockerfile", event.target.value)}
          />
        )}
      </Field>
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
  const create = useCreateBuild(project);
  const integrations = useGitIntegrations(org);
  const [form, setForm] = useState<BuildForm>(EMPTY_BUILD);
  const set = (key: keyof BuildForm, value: string) => setForm({ ...form, [key]: value });
  const problem = buildFormProblem(form);
  const typed = form.repository.trim() !== "";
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
            disabled={problem !== null}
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
          if (problem === null) create.mutate(buildCreateOf(form), { onSuccess: onClose });
        }}
      >
        <Field
          label="Repository"
          className="sm:col-span-2"
          error={typed ? problem : null}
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
              value={form.repository}
              onChange={(event) => set("repository", event.target.value)}
            />
          )}
        </Field>
        <Field label="Branch, tag, or commit">
          {(id) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="main"
              spellCheck={false}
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
        <Paths form={form} set={set} />
        <ProblemBanner error={create.error} className="sm:col-span-2" />
      </form>
    </Dialog>
  );
}
