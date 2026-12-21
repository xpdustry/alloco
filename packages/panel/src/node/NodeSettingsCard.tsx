import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { same, useEdit } from "../api/seen.ts";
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
import { Callout } from "../ui/Callout.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Input, Select } from "../ui/Field.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { SliderRow } from "../ui/ResourceSlider.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
import { parseAmount } from "../ui/sliderStops.ts";
import { cores } from "../ui/Usage.tsx";
import { PairList } from "../ui/ValueList.tsx";
import {
  type Draft,
  draftOf,
  editOf,
  GATEWAY_CPU_STOPS,
  GATEWAY_MEMORY_STOPS,
  headerProblems,
  type Level,
  listed,
  problemsOf,
  recreatesGateway,
  SETTING_LABELS,
  splitHeaders,
  stopsWithin,
} from "./nodeSettingsDraft.ts";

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
function HeadersRow({
  settings,
  draft,
  waiting,
  onChange,
}: {
  readonly settings: Settings;
  readonly draft: Draft["headers"];
  readonly waiting: boolean;
  readonly onChange: (headers: Draft["headers"]) => void;
}) {
  const stored = settings.hasOtlpHeaders;
  if (draft.mode === "replace") {
    const label = stored ? "New OTLP headers" : "OTLP headers";
    return (
      <WideRow>
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium">
              <Label text={label} waiting={waiting} />
            </span>
            <p className="text-xs text-pretty text-muted-foreground">
              Stored encrypted and never shown again.
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => onChange({ mode: "keep" })}>
            {stored ? "Keep current" : "Cancel"}
          </Button>
        </div>
        <PairList
          label={label}
          noun="header"
          name={{ label: "Name", placeholder: "Authorization" }}
          value={{ label: "Value", placeholder: "Bearer …" }}
          split={splitHeaders}
          pairs={draft.rows}
          problems={headerProblems(draft.rows)}
          onChange={(rows) => onChange({ mode: "replace", rows })}
        >
          {(input, row) => (
            <PasswordInput {...input} toggleSubject={`the value of ${row.toLowerCase()}`} />
          )}
        </PairList>
      </WideRow>
    );
  }
  const removing = draft.mode === "remove";
  return (
    <FieldRow
      label={<Label text="OTLP headers" waiting={waiting} />}
      description={
        removing
          ? "Removed when you save."
          : stored
            ? "Sent with every export. Write-only."
            : "Optional, such as a collector's API key."
      }
    >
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
      <Button size="sm" onClick={() => onChange({ mode: "replace", rows: [] })}>
        {stored ? "Replace" : "Add headers"}
      </Button>
      {stored ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onChange(removing ? { mode: "keep" } : { mode: "remove" })}
        >
          {removing ? "Undo" : "Remove"}
        </Button>
      ) : null}
    </FieldRow>
  );
}

function NodeForm({
  settings,
  onSaved,
  restart,
}: {
  readonly settings: Settings;
  /** A save makes how the last restart went old news. */
  readonly onSaved: () => void;
  readonly restart: ReactNode;
}) {
  const save = useUpdateNodeSettings();
  const edit = useEdit(settings, draftOf);
  const draft = edit.value;
  const set = (patch: Partial<Draft>) => edit.set({ ...draft, ...patch });
  const problems = problemsOf(draft);
  const [problem = null] = Object.values(problems);
  const changes = problem === null ? editOf(draft, edit.base) : null;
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
    <SettingsForm
      name="Node settings"
      dirty={changes === null ? !same(draft, draftOf(edit.base)) : Object.keys(changes).length > 0}
      problem={problem}
      moved={edit.moved}
      save={save}
      onSave={() => {
        if (changes === null) return undefined;
        return save.mutateAsync(
          { ...changes, revision: edit.revision },
          {
            onSuccess: () => {
              edit.restart();
              onSaved();
            },
          },
        );
      }}
      onReset={edit.restart}
    >
      <FieldRow
        label="Node name"
        description={`Leave empty to use the host's name, ${settings.hostName}.`}
        error={problems.nodeName ?? null}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            autoComplete="off"
            spellCheck={false}
            placeholder={settings.hostName}
            aria-describedby={describedBy}
            aria-invalid={problems.nodeName !== undefined}
            value={draft.nodeName}
            onChange={(event) => set({ nodeName: event.target.value })}
          />
        )}
      </FieldRow>
      <FieldRow label="Log level" description="The least severe line alloco logs and exports.">
        {(id, describedBy) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            options={LEVELS}
            value={draft.logLevel}
            onValueChange={(value) => {
              const level = LEVELS.find((each) => each.value === value);
              if (level !== undefined) set({ logLevel: level.value });
            }}
          />
        )}
      </FieldRow>
      <FieldRow
        label="Database backups kept"
        description="Scheduled backups of alloco.db. Manual ones stay until deleted."
        error={problems.keepSystemBackups ?? null}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            inputMode="numeric"
            aria-describedby={describedBy}
            aria-invalid={problems.keepSystemBackups !== undefined}
            value={draft.keepSystemBackups}
            onChange={(event) => set({ keepSystemBackups: event.target.value })}
          />
        )}
      </FieldRow>
      <WideRow className="gap-0.5 bg-muted/30">
        <h3 className="text-sm font-medium">Applies on restart</h3>
        <p className="text-xs text-pretty text-muted-foreground">
          What you save here waits for a restart of alloco. New gateway limits recreate the gateway
          then, which drops traffic for a few seconds.
        </p>
      </WideRow>
      {restart}
      <FieldRow
        label={<Label text="OTLP endpoint" waiting={waiting.has("otlpEndpoint")} />}
        description="Where alloco exports traces, metrics and logs. Leave empty to export nothing."
        error={problems.otlpEndpoint ?? null}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            type="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://otel.example.com:4318"
            className="font-mono"
            aria-describedby={describedBy}
            aria-invalid={problems.otlpEndpoint !== undefined}
            value={draft.otlpEndpoint}
            onChange={(event) => set({ otlpEndpoint: event.target.value })}
          />
        )}
      </FieldRow>
      <HeadersRow
        settings={settings}
        draft={draft.headers}
        waiting={waiting.has("otlpHeaders")}
        onChange={(headers) => set({ headers })}
      />
      <SliderRow
        label="Gateway CPU"
        unit="cores"
        stops={stopsWithin(GATEWAY_CPU_STOPS, hostCores)}
        available={null}
        value={draft.gatewayCores}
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
      <SliderRow
        label="Gateway memory"
        unit="GiB"
        stops={stopsWithin(GATEWAY_MEMORY_STOPS, hostGiB)}
        available={null}
        value={draft.gatewayMemoryGiB}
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
    </SettingsForm>
  );
}

/** How a restart went, once it is over, or `null` while it runs. */
function Outcome({ progress }: { readonly progress: UpdateProgress | undefined }) {
  switch (progress?.kind ?? "working") {
    case "working":
      return null;
    case "done":
      return <Callout tone="success">alloco restarted with its new settings.</Callout>;
    case "rolled_back":
      return (
        <Callout tone="danger" raised title="The restart rolled back">
          <p>
            The restarted node did not stay ready, so alloco runs as it did before. Its saved
            settings still wait for a restart.
          </p>
          {progress?.kind === "rolled_back" && progress.failure !== null ? (
            <p>{progress.failure}</p>
          ) : null}
        </Callout>
      );
    case "interrupted":
    case "stalled":
    case "timed_out":
      return (
        <Callout tone="warning" title="The restart has not finished">
          <p>Read the updater's log on the host.</p>
          <CopyableValue
            text="docker logs --tail 50 alloco-updater"
            what="Updater log command"
            className="font-semibold [&>span]:break-normal"
          />
        </Callout>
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
  if (started === null && settings.pendingRestart.length === 0) return null;
  return (
    <WideRow>
      {running ? (
        <Callout tone="info" busy>
          {progress?.kind === "working" && progress.label !== ""
            ? progress.label
            : "Starting the restart"}
          … The panel reconnects once alloco answers again.
        </Callout>
      ) : (
        <>
          {started === null ? null : <Outcome progress={progress} />}
          <PendingRestart settings={settings} onStarted={onStarted} />
        </>
      )}
    </WideRow>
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
      <Callout
        tone="warning"
        title="Saved, waiting for a restart"
        actions={
          settings.restart.supported ? (
            <GatedButton
              gate={gate}
              size="sm"
              variant="outline"
              disabled={busy || version === null}
              onClick={() => setConfirming(true)}
            >
              <Icon name="refresh" />
              Restart alloco
            </GatedButton>
          ) : undefined
        }
      >
        {pending}.
        {settings.restart.supported ? null : (
          <>
            {" "}
            Restart the node container on the host to apply them.{" "}
            {settings.restart.unsupportedReason}
          </>
        )}
      </Callout>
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
    <Group icon="sliders" title="Node settings" description="How alloco itself runs on this node.">
      <Loaded query={read} className="m-4">
        {(settings) => (
          <NodeForm
            settings={settings}
            onSaved={() => setStarted(null)}
            restart={<Restart settings={settings} started={started} onStarted={setStarted} />}
          />
        )}
      </Loaded>
    </Group>
  );
}
