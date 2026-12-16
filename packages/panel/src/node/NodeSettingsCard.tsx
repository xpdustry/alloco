import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useEdit } from "../api/seen.ts";
import {
  nodeSettingsQuery,
  type StartedUpdate,
  systemUpdateQuery,
  type UpdateProgress,
  useRestartSystem,
  useUpdateNodeSettings,
  useUpdateProgress,
} from "../api/system.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { parseAmount } from "../ui/sliderStops.ts";
import { cores } from "../ui/Usage.tsx";
import {
  type Draft,
  draftOf,
  editOf,
  GATEWAY_CPU_STOPS,
  GATEWAY_MEMORY_STOPS,
  type Level,
  listed,
  problemsOf,
  recreatesGateway,
  SETTING_LABELS,
  stopsWithin,
} from "./nodeSettingsDraft.ts";
import { Notice } from "./UpdatesCard.tsx";

type Settings = Schemas["NodeSettings"];

const LEVELS: ReadonlyArray<{ readonly value: Level; readonly label: string }> = [
  { value: "none", label: "None" },
  { value: "fatal", label: "Fatal" },
  { value: "error", label: "Error" },
  { value: "warn", label: "Warning" },
  { value: "info", label: "Info" },
  { value: "debug", label: "Debug" },
  { value: "trace", label: "Trace" },
];

function Section({
  title,
  hint,
  wide = false,
  children,
}: {
  readonly title: string;
  readonly hint: string;
  /** Two columns at most, for fields whose labels carry a badge. */
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <header>
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </header>
      <div className={cn("grid gap-4 md:grid-cols-2", !wide && "xl:grid-cols-3")}>{children}</div>
    </section>
  );
}

/** A field's label, marked while its saved value waits for a restart. */
function Label({ text, waiting }: { readonly text: string; readonly waiting: boolean }) {
  return (
    <span className="inline-flex min-h-5 flex-wrap items-center gap-1.5">
      {text}
      {waiting ? <Badge tone="warning">Waiting for restart</Badge> : null}
    </span>
  );
}

/** A slider's note, marked while its saved value waits for a restart. */
function Waiting({ waiting, text }: { readonly waiting: boolean; readonly text: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {waiting ? <Badge tone="warning">Waiting for restart</Badge> : null}
      {text}
    </span>
  );
}

/** The write-only headers: what is stored, and replacing or removing it. */
function HeadersField({
  settings,
  draft,
  error,
  disabled,
  waiting,
  onChange,
}: {
  readonly settings: Settings;
  readonly draft: Draft["headers"];
  readonly error: string | undefined;
  readonly disabled: boolean;
  readonly waiting: boolean;
  readonly onChange: (headers: Draft["headers"]) => void;
}) {
  const stored = settings.hasOtlpHeaders;
  if (draft.mode === "replace") {
    return (
      <Field
        label={<Label text={stored ? "New OTLP headers" : "OTLP headers"} waiting={waiting} />}
        hint="Key=Value pairs, separated by commas. Stored encrypted and never shown again."
        error={error ?? null}
      >
        {(id, hint) => (
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <PasswordInput
                id={id}
                data-autofocus
                autoComplete="off"
                spellCheck={false}
                aria-describedby={hint}
                aria-invalid={error !== undefined}
                className="font-mono"
                toggleSubject="headers"
                placeholder="Authorization=Bearer …"
                disabled={disabled}
                value={draft.text}
                onChange={(event) => onChange({ mode: "replace", text: event.target.value })}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="pointer-coarse:min-h-10"
              onClick={() => onChange({ mode: "keep" })}
            >
              {stored ? "Keep current" : "Cancel"}
            </Button>
          </div>
        )}
      </Field>
    );
  }
  const removing = draft.mode === "remove";
  return (
    <Field
      label={<Label text="OTLP headers" waiting={waiting} />}
      hint={
        removing
          ? "Removed when you save."
          : stored
            ? "Sent with every export. Write-only."
            : "Optional, such as a collector's API key."
      }
    >
      {() => (
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
          {stored && !removing ? (
            <span className="inline-flex items-center gap-1 text-sm">
              <Icon name="lock" className="size-3" />
              Headers stored
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">
              {removing ? "Headers will be removed" : "None"}
            </span>
          )}
          <span className="inline-flex gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:min-h-10"
              disabled={disabled}
              onClick={() => onChange({ mode: "replace", text: "" })}
            >
              {stored ? "Replace" : "Add headers"}
            </Button>
            {stored ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="pointer-coarse:min-h-10"
                disabled={disabled}
                onClick={() => onChange(removing ? { mode: "keep" } : { mode: "remove" })}
              >
                {removing ? "Undo" : "Remove"}
              </Button>
            ) : null}
          </span>
        </div>
      )}
    </Field>
  );
}

function SettingsForm({
  settings,
  gate,
  onSaved,
}: {
  readonly settings: Settings;
  readonly gate: Capability;
  /** A save makes how the last restart went old news. */
  readonly onSaved: () => void;
}) {
  const save = useUpdateNodeSettings();
  const edit = useEdit(settings, draftOf);
  const draft = edit.value;
  const set = (patch: Partial<Draft>) => edit.set({ ...draft, ...patch });
  const problems = problemsOf(draft);
  const invalid = Object.keys(problems).length > 0;
  const changes = invalid ? {} : editOf(draft, edit.base);
  const changed = Object.keys(changes).length > 0;
  const disabled = !gate.allowed;
  const waiting = new Set(settings.pendingRestart);
  const { host } = settings;
  const hostCores = host === null ? null : host.cpuMillis / 1000;
  const hostGiB = host === null ? null : host.memoryMib / 1024;
  /** A saved or typed limit above what the host has, which the slider offers no stop for. */
  const beyond = (typed: string, ceiling: number | null) =>
    ceiling !== null && (parseAmount(typed) ?? 0) > ceiling
      ? ", less than the gateway may use"
      : "";
  return (
    <form
      className="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid && changed) {
          save.mutate(
            { ...changes, revision: edit.revision },
            {
              onSuccess: () => {
                edit.restart();
                onSaved();
              },
            },
          );
        }
      }}
    >
      <CardBody className="flex flex-col gap-6">
        <Section title="Applies now" hint="Changes take effect as soon as you save.">
          <Field label="Log level" hint="The least severe line alloco logs and exports.">
            {(id, hint) => (
              <Select
                id={id}
                aria-describedby={hint}
                options={LEVELS}
                value={draft.logLevel}
                disabled={disabled}
                onValueChange={(value) => {
                  const level = LEVELS.find((each) => each.value === value);
                  if (level !== undefined) set({ logLevel: level.value });
                }}
              />
            )}
          </Field>
          <Field
            label="Database backups kept"
            hint="Scheduled backups of alloco.db. Manual ones stay until deleted."
            error={problems.keepSystemBackups ?? null}
          >
            {(id, hint) => (
              <Input
                id={id}
                inputMode="numeric"
                aria-describedby={hint}
                aria-invalid={problems.keepSystemBackups !== undefined}
                disabled={disabled}
                value={draft.keepSystemBackups}
                onChange={(event) => set({ keepSystemBackups: event.target.value })}
              />
            )}
          </Field>
          <Field
            label="Node name"
            hint={`Leave empty to use the host's name, ${settings.hostName}.`}
            error={problems.nodeName ?? null}
          >
            {(id, hint) => (
              <Input
                id={id}
                autoComplete="off"
                spellCheck={false}
                placeholder={settings.hostName}
                aria-describedby={hint}
                aria-invalid={problems.nodeName !== undefined}
                disabled={disabled}
                value={draft.nodeName}
                onChange={(event) => set({ nodeName: event.target.value })}
              />
            )}
          </Field>
        </Section>
        <Section
          wide
          title="Applies on restart"
          hint="Saved changes wait for a restart of alloco. New gateway limits recreate the gateway then, which drops traffic for a few seconds."
        >
          <Field
            label={<Label text="OTLP endpoint" waiting={waiting.has("otlpEndpoint")} />}
            hint="Where alloco exports traces, metrics and logs. Leave empty to export nothing."
            error={problems.otlpEndpoint ?? null}
          >
            {(id, hint) => (
              <Input
                id={id}
                type="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://otel.example.com:4318"
                className="font-mono"
                aria-describedby={hint}
                aria-invalid={problems.otlpEndpoint !== undefined}
                disabled={disabled}
                value={draft.otlpEndpoint}
                onChange={(event) => set({ otlpEndpoint: event.target.value })}
              />
            )}
          </Field>
          <HeadersField
            settings={settings}
            draft={draft.headers}
            error={problems.headers}
            disabled={disabled}
            waiting={waiting.has("otlpHeaders")}
            onChange={(headers) => set({ headers })}
          />
          <ResourceSlider
            label="Gateway CPU"
            unit="cores"
            stops={stopsWithin(GATEWAY_CPU_STOPS, hostCores)}
            available={null}
            value={draft.gatewayCores}
            disabled={disabled}
            error={problems.gatewayCores ?? null}
            hint={
              <Waiting
                waiting={waiting.has("gatewayCpuMillis")}
                text={
                  host === null
                    ? "How much CPU the gateway may use."
                    : `This host has ${cores(host.cpuMillis / 1000)}${beyond(draft.gatewayCores, hostCores)}.`
                }
              />
            }
            onChange={(gatewayCores) => set({ gatewayCores })}
          />
          <ResourceSlider
            label="Gateway memory"
            unit="GiB"
            stops={stopsWithin(GATEWAY_MEMORY_STOPS, hostGiB)}
            available={null}
            value={draft.gatewayMemoryGiB}
            disabled={disabled}
            error={problems.gatewayMemoryGiB ?? null}
            hint={
              <Waiting
                waiting={waiting.has("gatewayMemoryMib")}
                text={
                  host === null
                    ? "How much memory the gateway may use."
                    : `This host has ${Bytes.format(host.memoryMib * Bytes.MiB)}${beyond(draft.gatewayMemoryGiB, hostGiB)}.`
                }
              />
            }
            onChange={(gatewayMemoryGiB) => set({ gatewayMemoryGiB })}
          />
        </Section>
        <ChangedSince moved={edit.moved} onRestart={edit.restart} />
        <ProblemBanner error={save.error} />
      </CardBody>
      {gate.state === "denied" ? null : (
        <div className="flex flex-wrap items-center justify-end gap-3 border-t bg-muted/30 px-4 py-3">
          <GatedButton
            gate={gate}
            type="submit"
            variant="default"
            loading={save.isPending}
            disabled={invalid || !changed || edit.moved}
          >
            Save
          </GatedButton>
        </div>
      )}
    </form>
  );
}

/** How a restart went, once it is over, or `null` while it runs. */
function Outcome({ progress }: { readonly progress: UpdateProgress | undefined }) {
  switch (progress?.kind ?? "working") {
    case "working":
      return null;
    case "done":
      return <Notice tone="success">alloco restarted with its new settings.</Notice>;
    case "rolled_back":
      return (
        <Notice tone="danger">
          The restarted node did not stay ready, so alloco runs as it did before. Its saved settings
          still wait for a restart.
          {progress?.kind === "rolled_back" && progress.failure !== null ? (
            <p className="mt-1">{progress.failure}</p>
          ) : null}
        </Notice>
      );
    case "interrupted":
    case "stalled":
    case "timed_out":
      return (
        <Notice tone="warning">
          <p>The restart has not finished. Read the updater's log on the host.</p>
          <CopyableValue
            text="docker logs --tail 50 alloco-updater"
            what="Updater log command"
            className="mt-1 font-semibold pointer-coarse:min-h-10 [&>span]:break-normal"
          />
        </Notice>
      );
  }
}

/** Saved settings that wait for a restart, the restart itself, and how the last one went. */
function Restart({
  settings,
  started,
  onStarted,
}: {
  readonly settings: Settings;
  readonly started: StartedUpdate | null;
  readonly onStarted: (started: StartedUpdate) => void;
}) {
  const progress = useUpdateProgress(started).data;
  const running = started !== null && (progress === undefined || progress.kind === "working");
  return (
    <div className="flex flex-col gap-2 px-4 pt-4 empty:hidden">
      {running ? (
        <Notice tone="info" busy>
          {progress?.kind === "working" && progress.label !== ""
            ? progress.label
            : "Starting the restart"}
          … The panel reconnects once alloco answers again.
        </Notice>
      ) : (
        <>
          {started === null ? null : <Outcome progress={progress} />}
          <PendingRestart settings={settings} onStarted={onStarted} />
        </>
      )}
    </div>
  );
}

function PendingRestart({
  settings,
  onStarted,
}: {
  readonly settings: Settings;
  readonly onStarted: (started: StartedUpdate) => void;
}) {
  const gate = useCapability({ action: "system.update", targets: {} });
  const status = useQuery(systemUpdateQuery);
  const restart = useRestartSystem();
  const [confirming, setConfirming] = useState(false);
  const version = status.data?.version ?? null;
  if (settings.pendingRestart.length === 0) return null;
  const pending = listed(settings.pendingRestart.map((key) => SETTING_LABELS[key]));
  const busy = status.data?.inProgress === true || status.data?.needsRecovery === true;
  return (
    <>
      <Notice tone="warning">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p>
            Saved, waiting for a restart: {pending}.
            {settings.restart.supported ? null : (
              <>
                {" "}
                Restart the node container on the host to apply them.{" "}
                {settings.restart.unsupportedReason}
              </>
            )}
          </p>
          {settings.restart.supported ? (
            <GatedButton
              gate={gate}
              size="sm"
              variant="outline"
              className="pointer-coarse:min-h-10"
              disabled={busy || version === null}
              onClick={() => setConfirming(true)}
            >
              <Icon name="refresh" />
              Restart alloco
            </GatedButton>
          ) : null}
        </div>
      </Notice>
      {confirming && version !== null ? (
        <ConfirmDialog
          title="Restart alloco?"
          confirmLabel="Restart"
          pending={restart.isPending}
          error={restart.error}
          onClose={() => {
            restart.reset();
            setConfirming(false);
          }}
          onConfirm={() =>
            restart.mutate(undefined, {
              onSuccess: (begun) => {
                onStarted({
                  updateId: begun.restartId,
                  kind: "restart",
                  targetVersion: version,
                  fromVersion: version,
                  at: Date.now(),
                });
                setConfirming(false);
              },
            })
          }
        >
          <p>
            alloco stops and starts again with {pending}. The panel and API are unreachable for
            about 15 to 60 seconds.{" "}
            {recreatesGateway(settings.pendingRestart)
              ? "The gateway is recreated with its new limits, so sites drop traffic for a few seconds. "
              : "The gateway keeps serving sites. "}
            Servers keep running.
          </p>
          <p>If alloco does not stay ready, it comes back as it ran before, on its own.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** How alloco itself runs; shown only to those who may change it, as reading needs the same. */
export function NodeSettingsCard() {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const read = useQuery({ ...nodeSettingsQuery, enabled: gate.allowed });
  const [started, setStarted] = useState<StartedUpdate | null>(null);
  if (!gate.allowed) return null;
  return (
    <Card>
      <CardHeader title="Node settings" description="How alloco itself runs on this node." />
      <Loaded query={read} className="m-4">
        {(settings) => (
          <>
            <Restart settings={settings} started={started} onStarted={setStarted} />
            <SettingsForm settings={settings} gate={gate} onSaved={() => setStarted(null)} />
          </>
        )}
      </Loaded>
    </Card>
  );
}
