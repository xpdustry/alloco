import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { Field, Input, Select } from "../ui/Field.tsx";
import {
  type DestinationDraft,
  destinationProblems,
  LOCAL_DRAFT,
  MAX_BUCKET,
  MAX_PREFIX,
  MAX_REGION,
} from "./destinationDraft.ts";

const LOCAL = "local";

/** The organisation's S3 integrations, or none for someone who cannot read them. */
const useS3Integrations = (org: string) => {
  const gate = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const list = useQuery({ ...integrationsQuery(org), enabled: gate.allowed }).data?.integrations;
  return (list ?? []).filter((integration) => integration.kind === "s3");
};

const choicesOf = (
  integrations: ReadonlyArray<Schemas["Integration"]>,
  draft: DestinationDraft,
) => {
  const listed = integrations.map((integration) => ({
    value: integration.id,
    label: `S3: ${integration.name} (${integration.address})`,
  }));
  const unlisted =
    draft.kind === "s3" &&
    draft.integrationId !== "" &&
    !integrations.some((integration) => integration.id === draft.integrationId);
  return [
    { value: LOCAL, label: "This node" },
    ...listed,
    ...(unlisted ? [{ value: draft.integrationId, label: `S3: ${draft.integrationId}` }] : []),
  ];
};

/** A field's problem once its value moved from where the form started, as the policy's name does. */
const shownProblem = (
  draft: DestinationDraft,
  initial: DestinationDraft,
  field: "bucket" | "region" | "prefix",
) => (draft[field] === initial[field] ? null : (destinationProblems(draft)[field] ?? null));

export function DestinationFields({
  org,
  draft,
  initial,
  onChange,
}: {
  readonly org: string;
  readonly draft: DestinationDraft;
  /** The destination the form opened with. */
  readonly initial: DestinationDraft;
  readonly onChange: (draft: DestinationDraft) => void;
}) {
  const integrations = useS3Integrations(org);
  const s3 = draft.kind === "s3";
  const bucketProblem = shownProblem(draft, initial, "bucket");
  const prefixProblem = shownProblem(draft, initial, "prefix");
  const regionProblem = shownProblem(draft, initial, "region");
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <Field
        label="Destination"
        className="sm:col-span-2 sm:max-w-sm"
        hint={
          integrations.length === 0 && !s3
            ? "Add S3 storage in Integrations to keep backups off this node."
            : undefined
        }
      >
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            value={s3 ? draft.integrationId : LOCAL}
            options={choicesOf(integrations, draft)}
            onValueChange={(picked) =>
              onChange(
                picked === LOCAL
                  ? { ...draft, kind: "local" }
                  : { ...draft, kind: "s3", integrationId: picked },
              )
            }
          />
        )}
      </Field>
      {s3 ? (
        <>
          <Field label="Bucket" error={bucketProblem}>
            {(id, note) => (
              <Input
                id={id}
                maxLength={MAX_BUCKET}
                aria-describedby={note}
                aria-invalid={bucketProblem !== null || undefined}
                className="font-mono"
                placeholder="alloco-backups"
                value={draft.bucket}
                onChange={(event) => onChange({ ...draft, bucket: event.target.value })}
              />
            )}
          </Field>
          <Field
            label="Prefix"
            hint="Optional. Keys inside the bucket start with it."
            error={prefixProblem}
          >
            {(id, hint) => (
              <Input
                id={id}
                maxLength={MAX_PREFIX}
                aria-describedby={hint}
                aria-invalid={prefixProblem !== null || undefined}
                className="font-mono"
                placeholder="nightly/"
                value={draft.prefix}
                onChange={(event) => onChange({ ...draft, prefix: event.target.value })}
              />
            )}
          </Field>
          <Field
            label="Region"
            hint="Cloudflare R2 uses auto; MinIO accepts us-east-1."
            error={regionProblem}
          >
            {(id, hint) => (
              <Input
                id={id}
                maxLength={MAX_REGION}
                aria-describedby={hint}
                aria-invalid={regionProblem !== null || undefined}
                className="font-mono"
                placeholder={LOCAL_DRAFT.region}
                value={draft.region}
                onChange={(event) => onChange({ ...draft, region: event.target.value })}
              />
            )}
          </Field>
          <Field label="Addressing">
            {(id) => (
              <Select
                id={id}
                value={draft.addressing}
                options={[
                  { value: "path", label: "Path-style (MinIO, Garage, R2)" },
                  { value: "virtual", label: "Virtual-hosted (AWS S3)" },
                ]}
                onValueChange={(picked) =>
                  onChange({ ...draft, addressing: picked === "virtual" ? "virtual" : "path" })
                }
              />
            )}
          </Field>
        </>
      ) : null}
    </div>
  );
}
