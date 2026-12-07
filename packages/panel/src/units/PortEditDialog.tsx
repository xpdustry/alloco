import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { domainsQuery, useUpdatePort } from "../api/network.ts";
import { MAX_PORT } from "../org/ports.ts";
import { useOrgPorts } from "../projects/PortFields.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { portDomainNotes, type PortDomainNotes } from "./domains.ts";
import { editView, othersClaims, type EditView } from "./portEdit.ts";

type UnitPort = Schemas["UnitPort"];

export const LIVE_PORT = "Stop the server before changing or unpublishing its public port.";

function FreeLine({ free }: { readonly free: string | null }) {
  return free === null ? null : <p className="-mt-2 text-xs text-muted-foreground">{free}</p>;
}

function LinkedDomains({ notes }: { readonly notes: PortDomainNotes }) {
  return (
    <>
      {notes.kept === null ? null : (
        <p
          role="status"
          className="rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-info-foreground"
        >
          {notes.kept}
        </p>
      )}
      {notes.direct === null ? null : (
        <p
          role="status"
          className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs break-words text-warning-foreground"
        >
          {notes.direct}
        </p>
      )}
    </>
  );
}

function PublicPortField({
  view,
  typed,
  hint,
  busy,
  onTyped,
}: {
  readonly view: EditView;
  readonly typed: string;
  readonly hint: string;
  readonly busy: boolean;
  readonly onTyped: (typed: string) => void;
}) {
  const { error, offer } = view;
  return (
    <Field label="Public port" error={error} hint={hint}>
      {(id, described) => (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            min="1"
            max={MAX_PORT}
            placeholder={offer === null ? "" : String(offer)}
            className="w-28 font-mono"
            aria-describedby={described}
            aria-invalid={error !== null || undefined}
            disabled={busy}
            value={typed}
            onChange={(event) => onTyped(event.target.value)}
          />
          {offer === null ? null : (
            <Button
              variant="link"
              size="xs"
              className="h-auto p-0"
              disabled={busy}
              onClick={() => onTyped(String(offer))}
            >
              Use {offer}
            </Button>
          )}
        </div>
      )}
    </Field>
  );
}

const useDomainNotes = (unitId: string, port: string) =>
  portDomainNotes(
    // oxlint-disable-next-line alloco/no-empty-query-fallback -- only names the domains a change would touch; the Network tab beside it shows its domains or why they could not load.
    useQuery(domainsQuery(unitId)).data?.domains ?? [],
    port,
  );

const usePortContext = (org: string, port: UnitPort) => {
  const ports = useOrgPorts(org);
  const orgName = useQuery(orgQuery(org)).data?.organisation.name ?? "this organisation";
  const context =
    ports.ranges === undefined
      ? null
      : {
          orgName,
          ranges: ports.ranges,
          protocol: port.protocol,
          claims: othersClaims(ports.claims, port),
        };
  return { orgName, context };
};

function EditFooter({
  published,
  ready,
  busy,
  live,
  unpublishing,
  onUnpublish,
  onCancel,
  onSave,
}: {
  readonly published: boolean;
  readonly ready: boolean;
  readonly busy: boolean;
  readonly live: boolean;
  readonly unpublishing: boolean;
  readonly onUnpublish: () => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  return (
    <>
      {published ? (
        <Button
          variant="ghost"
          className="mr-auto text-muted-foreground"
          disabled={busy || live}
          loading={unpublishing}
          onClick={onUnpublish}
        >
          Make private
        </Button>
      ) : null}
      <Button variant="ghost" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
      <Button
        variant="default"
        disabled={!ready || busy || live}
        loading={busy && !unpublishing}
        onClick={onSave}
      >
        {published ? "Save port" : "Publish"}
      </Button>
    </>
  );
}

const hintOf = (view: EditView, reading: boolean, orgName: string) => {
  if (reading) return "Loading available ports…";
  return view.free ?? `No free ports available in ${orgName}.`;
};

function RunningNote({
  running,
  published,
}: {
  readonly running: boolean;
  readonly published: boolean;
}) {
  if (!running) return null;
  return (
    <p
      role="status"
      className={cn(
        "rounded-md border px-3 py-2 text-xs",
        published
          ? "border-warning/30 bg-warning/10 text-warning-foreground"
          : "border-info/30 bg-info/10 text-info-foreground",
      )}
    >
      {published
        ? `This server is running and currently holds this port. ${LIVE_PORT}`
        : "This server is running. The public port will be published the next time it starts."}
    </p>
  );
}

export function PortEditDialog({
  unitId,
  org,
  port,
  running,
  onClose,
}: {
  readonly unitId: string;
  readonly org: string;
  readonly port: UnitPort;
  readonly running: boolean;
  readonly onClose: () => void;
}) {
  const update = useUpdatePort(unitId);
  const { orgName, context } = usePortContext(org, port);
  const notes = useDomainNotes(unitId, port.id);
  const [typed, setTyped] = useState(String(port.hostPort ?? ""));
  const view = editView(typed, port.hostPort, context);
  const busy = update.isPending;
  const send = (hostPort: number | null) =>
    update.mutate({ portId: port.id, hostPort }, { onSuccess: onClose });
  const name = `${port.containerPort}/${port.protocol}`;
  const published = port.hostPort !== null;
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!busy}
      title={published ? `Edit public port for ${name}` : `Publish ${name}`}
      description="Exposes this port publicly on the node's address so anyone on the internet can connect."
      footer={
        <EditFooter
          published={published}
          ready={view.ready}
          busy={busy}
          live={running && published}
          unpublishing={busy && update.variables?.hostPort === null}
          onUnpublish={() => send(null)}
          onCancel={onClose}
          onSave={() => send(view.hostPort)}
        />
      }
    >
      <div className="flex flex-col gap-4">
        <PublicPortField
          view={view}
          typed={typed}
          hint={hintOf(view, context === null, orgName)}
          busy={busy}
          onTyped={setTyped}
        />
        {view.error === null ? null : <FreeLine free={view.free} />}
        <LinkedDomains notes={notes} />
        <RunningNote running={running} published={published} />
        <ProblemBanner error={update.error} />
      </div>
    </Dialog>
  );
}
