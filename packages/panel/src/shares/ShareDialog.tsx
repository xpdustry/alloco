import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useCreateShare } from "../api/shares.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { allOf } from "../org/gates.ts";
import { useScopeOptions } from "../org/ScopeName.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import {
  BY_ID,
  GRANTS,
  receiverChoices,
  receiverOf,
  serverOf,
  shareTitleOf,
  takenReceivers,
} from "./shares.ts";

function WhatField({
  org,
  value,
  onChange,
}: {
  readonly org: string;
  readonly value: string;
  readonly onChange: (scope: string) => void;
}) {
  const options = useScopeOptions(org).flatMap((entry) =>
    "options" in entry && entry.options.every((option) => serverOf(option.value) !== null)
      ? [entry]
      : [],
  );
  return (
    <Field label="Server">
      {(id, hint) => (
        <Select
          id={id}
          aria-describedby={hint}
          value={value}
          placeholder="Select a server"
          options={options}
          onValueChange={onChange}
        />
      )}
    </Field>
  );
}

function PickedField({
  choices,
  value,
  onChange,
}: {
  readonly choices: ReadonlyArray<Schemas["Organisation"]>;
  readonly value: string;
  readonly onChange: (org: string) => void;
}) {
  return (
    <Field
      label="Share with"
      hint="Requires “Share a server with another organisation” in the receiving organisation."
    >
      {(id, hint) => (
        <Select
          id={id}
          aria-describedby={hint}
          value={value}
          placeholder="Select an organisation"
          options={[
            ...choices.map((each) => ({ value: each.id, label: each.name })),
            { value: BY_ID, label: "Another organisation (by ID)" },
          ]}
          onValueChange={onChange}
        />
      )}
    </Field>
  );
}

function TypedField({
  label,
  taken,
  value,
  onChange,
}: {
  readonly label: string;
  readonly taken: boolean;
  readonly value: string;
  readonly onChange: (text: string) => void;
}) {
  return (
    <Field
      label={label}
      hint="Ask someone who may share servers in that organisation for its ID."
      error={taken ? "Already shared with that organisation." : null}
    >
      {(id, hint) => (
        <Input
          id={id}
          aria-describedby={hint}
          placeholder="org_…"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

const useShareGate = (scope: string, receiver: string | null) => {
  const here = useCapability(
    serverOf(scope) === null ? null : { action: "share.create", targets: { scope } },
  );
  const there = useCapability(
    receiver === null ? null : { action: "share.create", targets: { scope: `org:${receiver}` } },
  );
  return allOf([here, there]);
};

const useShareDraft = (
  org: string,
  fixed: string | null,
  outgoing: ReadonlyArray<Schemas["Share"]>,
) => {
  const [what, setWhat] = useState("");
  const [picked, setPicked] = useState("");
  const [typed, setTyped] = useState("");
  const scope = fixed ?? what;
  const taken = takenReceivers(outgoing, scope);
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- a receiving organisation can also be typed by id, and the node checks it either way.
  const choices = receiverChoices(useQuery(orgsQuery).data?.organisations ?? [], org, taken);
  const receiving = receiverOf(choices, picked, typed, taken);
  const gate = useShareGate(scope, receiving.receiver);
  const ready = serverOf(scope) !== null && receiving.receiver !== null && !receiving.taken;
  const blocked = ready
    ? null
    : fixed === null
      ? "Select a server and receiving organisation."
      : "Select a receiving organisation.";
  return {
    what,
    setWhat,
    picked,
    setPicked,
    typed,
    setTyped,
    scope,
    choices,
    receiving,
    gate,
    blocked,
    ready,
  };
};

type Draft = ReturnType<typeof useShareDraft>;

function ReceiverFields({ draft }: { readonly draft: Draft }) {
  const offered = draft.choices.length > 0;
  return (
    <>
      {offered ? (
        <PickedField choices={draft.choices} value={draft.picked} onChange={draft.setPicked} />
      ) : null}
      {draft.receiving.byId ? (
        <TypedField
          label="Organisation ID"
          taken={draft.receiving.taken}
          value={draft.typed}
          onChange={draft.setTyped}
        />
      ) : null}
    </>
  );
}

export function ShareDialog({
  org,
  scope: fixed,
  outgoing,
  onClose,
}: {
  readonly org: string;
  readonly scope: string | null;
  readonly outgoing: ReadonlyArray<Schemas["Share"]>;
  readonly onClose: () => void;
}) {
  const draft = useShareDraft(org, fixed, outgoing);
  const create = useCreateShare();
  const { scope } = draft;
  return (
    <FormDialog
      title={shareTitleOf(fixed !== null)}
      description={GRANTS}
      submitLabel="Share"
      pending={create.isPending}
      ready={draft.ready}
      gate={draft.gate}
      blocked={draft.blocked}
      error={create.error}
      onSubmit={() =>
        create.mutate(
          { scope, receivingOrgId: draft.receiving.receiver ?? "" },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      {fixed === null ? <WhatField org={org} value={draft.what} onChange={draft.setWhat} /> : null}
      <ReceiverFields draft={draft} />
    </FormDialog>
  );
}
