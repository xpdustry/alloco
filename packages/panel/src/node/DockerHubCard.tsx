import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useEdit, usePinned } from "../api/seen.ts";
import { dockerHubQuery, useUpdateDockerHub } from "../api/system.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { FormDialog } from "../org/FormDialog.tsx";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";

type Credential = Schemas["DockerHubCredential"];

const MAX_USERNAME = 256;
const MAX_TOKEN = 1024;
const SPACE = /\s/u;

interface Draft {
  readonly username: string;
  readonly token: string;
}

const draftOf = (credential: Credential): Draft => ({
  username: credential.username ?? "",
  token: "",
});

/** Mirrors the server: a username and token without spaces. */
const spacesOf = (draft: Draft) => ({
  username: SPACE.test(draft.username.trim()) ? "The username cannot contain spaces." : null,
  token: SPACE.test(draft.token) ? "The access token cannot contain spaces." : null,
});

/**
 * Why the draft cannot be saved: spaces first, then what is missing (a token is required until one
 * is stored), then nothing new, as a save that changes nothing only bumps the revision.
 */
const problemOf = (draft: Draft, credential: Credential): string | null => {
  const spaces = spacesOf(draft);
  if (spaces.username !== null || spaces.token !== null) return spaces.username ?? spaces.token;
  if (draft.username.trim() === "") return "Enter the Docker Hub username.";
  if (!credential.hasCredential && draft.token === "") return "Enter an access token.";
  if (draft.username.trim() === credential.username && draft.token === "") {
    return "Nothing changed yet.";
  }
  return null;
};

function CredentialDialog({
  credential,
  gate,
  onClose,
}: {
  readonly credential: Credential;
  readonly gate: Capability;
  readonly onClose: () => void;
}) {
  const stored = credential.hasCredential;
  const save = useUpdateDockerHub("Docker Hub account saved");
  const edit = useEdit(credential, draftOf);
  const problem = problemOf(edit.value, edit.base);
  const spaces = spacesOf(edit.value);
  return (
    <FormDialog
      title={credential.username === null ? "Add Docker Hub account" : "Edit Docker Hub account"}
      submitLabel="Save"
      pending={save.isPending}
      ready={problem === null && !edit.moved}
      blocked={problem}
      error={save.error}
      gate={gate}
      onSubmit={() =>
        save.mutate(
          {
            revision: edit.revision,
            username: edit.value.username.trim(),
            ...(edit.value.token === "" ? {} : { credential: edit.value.token }),
          },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      <ChangedSince moved={edit.moved} onRestart={edit.restart} />
      <Field label="Username" hint="The account this token belongs to." error={spaces.username}>
        {(id, hint) => (
          <Input
            id={id}
            data-autofocus
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hint}
            maxLength={MAX_USERNAME}
            aria-invalid={spaces.username !== null}
            className="font-mono"
            value={edit.value.username}
            onChange={(event) => edit.set({ ...edit.value, username: event.target.value })}
          />
        )}
      </Field>
      <Field
        label={stored ? "New access token" : "Access token"}
        hint={
          stored
            ? "Leave blank to keep the current token."
            : "A read-only Docker Hub access token. Stored encrypted on the node, sent to Docker only with each pull, and never shown again."
        }
        error={spaces.token}
      >
        {(id, hint) => (
          <PasswordInput
            id={id}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hint}
            maxLength={MAX_TOKEN}
            aria-invalid={spaces.token !== null}
            className="font-mono"
            toggleSubject="access token"
            value={edit.value.token}
            onChange={(event) => edit.set({ ...edit.value, token: event.target.value })}
          />
        )}
      </Field>
    </FormDialog>
  );
}

function RemoveDialog({
  credential,
  onClose,
}: {
  readonly credential: Credential;
  readonly onClose: () => void;
}) {
  const remove = useUpdateDockerHub("Docker Hub account removed");
  const pinned = usePinned(credential);
  return (
    <ConfirmDialog
      title="Remove Docker Hub account?"
      confirmLabel="Remove account"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() =>
        remove.mutate({ revision: pinned.revision, username: null }, { onSuccess: onClose })
      }
    >
      <p>
        The stored token will be permanently deleted. Pulls from Docker Hub that no organisation's
        registry integration covers go back to anonymous pull limits.
      </p>
    </ConfirmDialog>
  );
}

function Account({
  credential,
  gate,
}: {
  readonly credential: Credential;
  readonly gate: Capability;
}) {
  const [open, setOpen] = useState<"edit" | "remove" | null>(null);
  const set = credential.username !== null;
  return (
    <Card>
      <CardHeader
        title="Docker Hub"
        description="Used for docker.io pulls when the organisation has no matching registry."
        actions={
          <span className="inline-flex gap-2">
            {set ? (
              <GatedButton
                gate={gate}
                size="toolbar"
                variant="ghost"
                onClick={() => setOpen("remove")}
              >
                Remove
              </GatedButton>
            ) : null}
            <GatedButton
              gate={gate}
              size="toolbar"
              variant={set ? "outline" : "default"}
              onClick={() => setOpen("edit")}
            >
              <Icon name={set ? "edit" : "plus"} />
              {set ? "Edit" : "Add account"}
            </GatedButton>
          </span>
        }
      />
      <CardBody>
        <dl className="grid grid-cols-2 gap-3">
          <Detail label="Username" mono={set}>
            {credential.username ?? <span className="text-muted-foreground">Anonymous pulls</span>}
          </Detail>
          {set ? (
            <Detail label="Access token">
              {credential.hasCredential ? (
                <span className="inline-flex items-center gap-1">
                  <Icon name="lock" className="size-3" />
                  Token stored
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-warning">
                  <Icon name="alert" />
                  Missing token. Pulls are anonymous until one is added.
                </span>
              )}
            </Detail>
          ) : null}
        </dl>
      </CardBody>
      {open === "edit" ? (
        <CredentialDialog credential={credential} gate={gate} onClose={() => setOpen(null)} />
      ) : null}
      {open === "remove" ? (
        <RemoveDialog credential={credential} onClose={() => setOpen(null)} />
      ) : null}
    </Card>
  );
}

/** The node's Docker Hub sign-in; shown only to those who may change it, as reading needs the same. */
export function DockerHubCard() {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const read = useQuery({ ...dockerHubQuery, enabled: gate.allowed });
  if (!gate.allowed) return null;
  return (
    <Loaded query={read}>{(credential) => <Account credential={credential} gate={gate} />}</Loaded>
  );
}
