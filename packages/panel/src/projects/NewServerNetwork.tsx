import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { AddRangeDialog } from "../org/PortRanges.tsx";
import { sharedServers } from "../shares/shares.ts";
import { Button } from "../ui/Button.tsx";
import { Checkbox, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { toggled } from "../units/startOrder.ts";
import { randomSecret } from "./AppPresets.ts";
import {
  claimsFor,
  EMPTY_VARIABLE,
  kindOf,
  published,
  variableProblem,
  type Draft,
  type VariableRow,
} from "./newServerDraft.ts";
import type { useOrgUnits } from "./orgUnits.ts";
import { EMPTY_PORT, exposureOf, type PortDraft } from "./portDraft.ts";
import { PortFields, type OrgPorts } from "./PortFields.tsx";
import type { RecipeFacts } from "./recipeFacts.ts";
import { REMOVE_MARK, useRowFocus } from "./rowFocus.ts";

function Heading({ title, hint }: { readonly title: string; readonly hint: string }) {
  return (
    <div>
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

const listed = (words: ReadonlyArray<string>) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const ASK_ADMIN = "An organisation admin can add a public port range under Organisation, Budget.";

/** Says why a game's port stays private, which leaves players unable to join from the internet. */
export function PortReach({
  ports,
  draft,
  change,
}: {
  readonly ports: OrgPorts;
  readonly draft: Draft;
  readonly change: (next: (draft: Draft) => Draft) => void;
}) {
  const [adding, setAdding] = useState(false);
  const shut = draft.ports.filter((port) => exposureOf(port) === "private");
  if (kindOf(draft) !== "game" || shut.length === 0 || ports.ranges === undefined) return null;
  const room = { ranges: ports.ranges, claims: ports.claims };
  const opened = published(draft.ports, room);
  const which = `${shut.length === 1 ? "Port" : "Ports"} ${listed(shut.map((port) => port.container))}`;
  const free = opened.some((port, index) => port !== draft.ports[index]);
  let reason = `${which} ${shut.length === 1 ? "is" : "are"} private to this project, so players cannot join from the internet.`;
  if (ports.ranges.length === 0) {
    reason = `This organisation has no public port range yet, so ${which.toLowerCase()} ${shut.length === 1 ? "stays" : "stay"} private and players cannot join from the internet. ${ASK_ADMIN}`;
  } else if (!free) {
    reason = `Every public port in this organisation's ranges is taken, so ${which.toLowerCase()} ${shut.length === 1 ? "stays" : "stay"} private and players cannot join from the internet. ${ASK_ADMIN}`;
  }
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm"
    >
      <Icon name="alert" className="text-warning" />
      <p className="min-w-0 flex-1 basis-60">{reason}</p>
      {free ? (
        <Button size="sm" onClick={() => change((previous) => ({ ...previous, ports: opened }))}>
          <Icon name="globe" />
          Make public
        </Button>
      ) : (
        <GatedButton gate={ports.addRange} size="sm" onClick={() => setAdding(true)}>
          <Icon name="plus" />
          Add port range
        </GatedButton>
      )}
      {adding ? <AddRangeDialog org={ports.org} onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

const recipePortsText = (facts: RecipeFacts | undefined) =>
  (facts?.ports ?? []).map((port) => `${port.containerPort}/${port.protocol}`).join(", ");

function Ports({
  ports,
  list,
  recipePorts,
  onChange,
  children,
}: {
  readonly ports: OrgPorts;
  readonly list: ReadonlyArray<PortDraft>;
  readonly recipePorts: string | null;
  readonly onChange: (ports: ReadonlyArray<PortDraft>) => void;
  readonly children: ReactNode;
}) {
  const focus = useRowFocus();
  return (
    <section className="flex flex-col gap-3">
      <Heading
        title="Ports"
        hint={
          recipePorts === null || recipePorts === ""
            ? "Optional. Background workers don't need ports, and you can add them later."
            : `If left empty, the recipe's default ports (${recipePorts}) open privately. Add them here to expose them.`
        }
      />
      {children}
      {list.length === 0 ? null : (
        <ul ref={focus.list} aria-label="Ports" className="flex flex-col gap-3">
          {list.map((port, index) => (
            <li
              // oxlint-disable-next-line react/no-array-index-key -- rows have no identity but their place
              key={index}
              className="rounded-lg border p-3"
            >
              <PortFields
                value={port}
                ports={ports}
                claims={claimsFor(list, index, ports.claims)}
                onChange={(next) =>
                  onChange(list.map((each, other) => (other === index ? next : each)))
                }
                onRemove={() => {
                  onChange(list.filter((_, other) => other !== index));
                  focus.removed(index);
                }}
              />
            </li>
          ))}
        </ul>
      )}
      <Button
        ref={focus.add}
        size="sm"
        className="w-fit"
        variant={list.length === 0 ? "outline" : "ghost"}
        onClick={() => onChange([...list, EMPTY_PORT])}
      >
        <Icon name="plus" />
        Add port
      </Button>
    </section>
  );
}

function VariableLine({
  row,
  problem,
  onChange,
  onRemove,
}: {
  readonly row: VariableRow;
  readonly problem: string | null;
  readonly onChange: (row: VariableRow) => void;
  readonly onRemove: () => void;
}) {
  const label = row.key.trim() === "" ? "variable" : row.key.trim();
  return (
    <li className="flex flex-col gap-2 sm:flex-row sm:items-start">
      <Input
        aria-label="Name"
        className="font-mono sm:w-56"
        placeholder="NAME"
        spellCheck={false}
        aria-invalid={(problem !== null && row.key !== "") || undefined}
        value={row.key}
        onChange={(event) => onChange({ ...row, key: event.target.value })}
      />
      <div className="min-w-0 flex-1">
        {row.secret ? (
          <PasswordInput
            aria-label={`Value of ${label}`}
            toggleSubject={label}
            copyable
            value={row.value}
            onChange={(event) => onChange({ ...row, value: event.target.value })}
          />
        ) : (
          <Input
            aria-label={`Value of ${label}`}
            className="font-mono"
            placeholder="value"
            value={row.value}
            onChange={(event) => onChange({ ...row, value: event.target.value })}
          />
        )}
      </div>
      <div className="flex items-center gap-1 sm:h-8 sm:w-40">
        <Checkbox
          label="Secret"
          checked={row.secret}
          onCheckedChange={(secret) => onChange({ ...row, secret })}
        />
        {row.secret ? (
          <Tooltip content="Generate a random value">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Generate a value for ${label}`}
              className="text-muted-foreground"
              onClick={() => onChange({ ...row, value: randomSecret() })}
            >
              <Icon name="refresh" />
            </Button>
          </Tooltip>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive"
          aria-label={`Remove variable ${row.key.trim()}`.trimEnd()}
          {...REMOVE_MARK}
          onClick={onRemove}
        >
          <Icon name="trash" />
        </Button>
      </div>
    </li>
  );
}

function Variables({
  rows,
  onChange,
}: {
  readonly rows: ReadonlyArray<VariableRow>;
  readonly onChange: (rows: ReadonlyArray<VariableRow>) => void;
}) {
  const focus = useRowFocus();
  return (
    <section className="flex flex-col gap-3">
      <Heading
        title="Environment variables"
        hint="Server-specific overrides on top of project variables. Secrets are stored encrypted, and every reveal is recorded in Activity."
      />
      {rows.length === 0 ? null : (
        <ul ref={focus.list} aria-label="Environment variables" className="flex flex-col gap-2">
          {rows.map((row, index) => (
            <VariableLine
              // oxlint-disable-next-line react/no-array-index-key -- rows have no identity but their place
              key={index}
              row={row}
              problem={variableProblem(row, rows.slice(0, index))}
              onChange={(next) =>
                onChange(rows.map((each, other) => (other === index ? next : each)))
              }
              onRemove={() => {
                onChange(rows.filter((_, other) => other !== index));
                focus.removed(index);
              }}
            />
          ))}
        </ul>
      )}
      <Button
        ref={focus.add}
        size="sm"
        className="w-fit"
        variant={rows.length === 0 ? "outline" : "ghost"}
        onClick={() => onChange([...rows, EMPTY_VARIABLE])}
      >
        <Icon name="plus" />
        Add variable
      </Button>
    </section>
  );
}

interface Picker {
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
}

function UnitChoice({
  id,
  name,
  picker,
}: {
  readonly id: string;
  readonly name: ReactNode;
  readonly picker: Picker;
}) {
  return (
    <Checkbox
      label={<span className="truncate font-medium">{name}</span>}
      checked={picker.selected.includes(id)}
      onCheckedChange={() => picker.onChange(toggled(picker.selected, id))}
    />
  );
}

function Shared({ org, picker }: { readonly org: string; readonly picker: Picker }) {
  const gate = useCapability({ action: "share.list", targets: { org } });
  const incoming = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed }).data?.incoming;
  const shared = sharedServers(incoming ?? []);
  return shared.length === 0 ? null : (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 truncate text-xs text-muted-foreground">Shared with you</legend>
      {shared.map((server) => (
        <UnitChoice key={server.id} id={server.id} name={server.name} picker={picker} />
      ))}
    </fieldset>
  );
}

function StartsAfter({
  org,
  orgUnits,
  picker,
}: {
  readonly org: string;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly picker: Picker;
}) {
  const groups = orgUnits.rows.filter((row) => (row.units ?? []).length > 0);
  const loading = orgUnits.projects.data === undefined;
  return (
    <section className="flex flex-col gap-3">
      <Heading
        title="Starts after"
        hint="This server waits for the selected servers to be running before starting."
      />
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {loading ? "Loading organisation servers…" : "No other servers in this organisation yet."}
        </p>
      ) : null}
      <div className="grid gap-4 empty:hidden sm:grid-cols-2">
        {groups.map((row) => (
          <fieldset key={row.project.id} className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1 truncate text-xs text-muted-foreground">
              {row.project.name}
            </legend>
            {(row.units ?? []).map((unit) => (
              <UnitChoice key={unit.id} id={unit.id} name={unit.name} picker={picker} />
            ))}
          </fieldset>
        ))}
        <Shared org={org} picker={picker} />
      </div>
    </section>
  );
}

export function NetworkStep({
  org,
  ports,
  orgUnits,
  facts,
  draft,
  change,
}: {
  readonly org: string;
  readonly ports: OrgPorts;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly facts: RecipeFacts | undefined;
  readonly draft: Draft;
  readonly change: (next: (draft: Draft) => Draft) => void;
}) {
  return (
    <div className="flex flex-col gap-8">
      <Ports
        ports={ports}
        list={draft.ports}
        recipePorts={kindOf(draft) === "game" ? recipePortsText(facts) : null}
        onChange={(next) => change((previous) => ({ ...previous, ports: next }))}
      >
        <PortReach ports={ports} draft={draft} change={change} />
      </Ports>
      <Variables
        rows={draft.variables}
        onChange={(next) => change((previous) => ({ ...previous, variables: next }))}
      />
      <StartsAfter
        org={org}
        orgUnits={orgUnits}
        picker={{
          selected: draft.startsAfter,
          onChange: (next) => change((previous) => ({ ...previous, startsAfter: next })),
        }}
      />
    </div>
  );
}
