import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { AddRangeDialog } from "../org/PortRanges.tsx";
import { sharedServers } from "../shares/shares.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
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
        hint="These values override project variables. Activity records who reveals a secret."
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

function StartsAfter({
  org,
  orgUnits,
  picker,
}: {
  readonly org: string;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly picker: Picker;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const gate = useCapability({ action: "share.list", targets: { org } });
  const shares = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed });
  const shared = gate.allowed && shares.data ? sharedServers(shares.data.incoming) : [];
  const groups = [
    ...orgUnits.rows.map(({ project, units }) => ({ id: project.id, name: project.name, units })),
    {
      id: "shared",
      name: "Shared with you",
      units: shared.map((server) => ({ id: server.id, name: `${server.from} / ${server.name}` })),
    },
  ];
  const needle = search.trim().toLowerCase();
  const matches = groups.flatMap((group) => {
    const units = group.units?.filter((unit) =>
      `${group.name} ${unit.name}`.toLowerCase().includes(needle),
    );
    return units?.length ? [{ ...group, units }] : [];
  });
  const loading =
    orgUnits.projects.isPending ||
    orgUnits.rows.some((row) => row.read.state === "loading") ||
    (gate.allowed && shares.isPending);
  const failed =
    orgUnits.projects.isError ||
    orgUnits.rows.some((row) => row.read.state === "failed") ||
    (gate.allowed && shares.isError);
  const toggle = (id: string) => picker.onChange(toggled(picker.selected, id));
  const close = () => {
    setOpen(false);
    setSearch("");
  };
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-medium">Wait for</h3>
        {picker.selected.map((id) => {
          const group = groups.find((g) => g.units?.some((unit) => unit.id === id));
          const server = group?.units?.find((unit) => unit.id === id);
          const label = group && server ? `${group.name} / ${server.name}` : id;
          return (
            <Button
              key={id}
              type="button"
              className="max-w-full min-w-0"
              size="sm"
              aria-label={`Remove ${label}`}
              onClick={() => toggle(id)}
            >
              <span className="truncate">{label}</span>
              <Icon name="close" />
            </Button>
          );
        })}
        <Button
          type="button"
          size="icon-sm"
          aria-label="Choose servers to wait for"
          onClick={() => setOpen(true)}
        >
          <Icon name="plus" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Wait for these servers to be ready. If a readiness check times out, startup continues.
      </p>
      {open ? (
        <Dialog
          open
          title="Wait for"
          onClose={close}
          footer={
            <>
              <span className="mr-auto text-xs text-muted-foreground">
                {picker.selected.length} selected
              </span>
              <Button type="button" variant="default" onClick={close}>
                Done
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <Input
              type="search"
              data-autofocus
              aria-label="Find a server or project"
              placeholder="Find a server or project…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="flex max-h-80 flex-col gap-4 overflow-y-auto p-1">
              {matches.map((group) => (
                <fieldset key={group.id} className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-1 truncate text-xs text-muted-foreground">
                    {group.name}
                  </legend>
                  {group.units.map((unit) => (
                    <Checkbox
                      key={unit.id}
                      label={<span className="truncate font-medium">{unit.name}</span>}
                      checked={picker.selected.includes(unit.id)}
                      onCheckedChange={() => toggle(unit.id)}
                    />
                  ))}
                </fieldset>
              ))}
              {failed ? (
                <p role="alert" className="text-sm text-destructive">
                  Some servers could not be loaded.
                </p>
              ) : null}
              {loading ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading servers…
                </p>
              ) : null}
              {!failed && !loading && matches.length === 0 ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {needle ? "No matching servers." : "No other servers available."}
                </p>
              ) : null}
            </div>
          </div>
        </Dialog>
      ) : null}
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
