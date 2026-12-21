import { DnsResolvers as Resolvers } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { domainSettingsQuery, useUpdateDomainSettings } from "../api/network.ts";
import { ProblemError } from "../api/problem.ts";
import { same, useEdit } from "../api/seen.ts";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Group } from "../ui/Group.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
import { ValueList } from "../ui/ValueList.tsx";
import { filled, firstOf, rowProblems } from "../ui/valueRows.ts";

const rowsOf = (settings: Schemas["DomainSettings"]): ReadonlyArray<string> =>
  settings.dnsResolvers;

const resolverProblem = (address: string) => {
  const problem = Resolvers.problem(address);
  if (problem !== undefined) return `${address} ${problem}.`;
  return address.length > Resolvers.MAX_LENGTH
    ? `Use at most ${Resolvers.MAX_LENGTH} characters.`
    : null;
};

const resolverProblems = (rows: ReadonlyArray<string>) =>
  filled(rows).length === 0
    ? ["Enter at least one resolver address."]
    : rowProblems(rows, resolverProblem, { noun: "resolver", max: Resolvers.MAX });

/** The node's refusal at the row it names, or `null` when it is about none of them. */
const refusedAt = (rows: ReadonlyArray<string>, error: unknown) => {
  if (!(error instanceof ProblemError) || error.code !== "invalid_domain") return null;
  const { detail } = error;
  const at = rows.findIndex((row) => row.trim() !== "" && detail?.startsWith(`${row.trim()} `));
  return at === -1 ? null : rows.map((_, index) => (index === at ? detail : null));
};

function ResolversForm({ settings }: { readonly settings: Schemas["DomainSettings"] }) {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const save = useUpdateDomainSettings();
  const edit = useEdit(settings, rowsOf);
  const resolvers = filled(edit.value);
  const dirty = !same(resolvers, edit.base.dnsResolvers);
  const refused = refusedAt(edit.value, save.error);
  const problems = dirty ? (refused ?? resolverProblems(edit.value)) : [];
  return (
    <Group
      icon="search"
      title="Domain DNS checks"
      description="Approve domains in organisation settings to skip TXT verification."
    >
      <SettingsForm
        name="Domain DNS checks"
        dirty={dirty}
        problem={firstOf(problems)}
        moved={edit.moved}
        // A refusal of one address is said at its row.
        save={{ error: refused === null ? save.error : null, reset: save.reset }}
        onSave={() =>
          save.mutateAsync(
            { revision: edit.revision, dnsResolvers: [...resolvers] },
            { onSuccess: edit.restart },
          )
        }
        onReset={edit.restart}
      >
        <FieldRow
          label="Fallback DNS resolvers"
          description="IP addresses asked in order when the zone’s nameservers are unreachable."
          value={
            gate.state === "denied" ? (
              <span className="font-mono text-xs">{edit.value.join(", ")}</span>
            ) : undefined
          }
        >
          {(id, describedBy) => (
            <ValueList
              id={id}
              aria-describedby={describedBy}
              label="Fallback DNS resolvers"
              noun="resolver"
              max={Resolvers.MAX}
              placeholder="1.1.1.1"
              disabled={!gate.allowed}
              values={edit.value}
              problems={problems}
              onChange={(rows) => {
                // What the node refused is no longer what is typed.
                save.reset();
                edit.set(rows);
              }}
            />
          )}
        </FieldRow>
      </SettingsForm>
    </Group>
  );
}

export function DnsResolvers() {
  const settings = useQuery(domainSettingsQuery);
  return <Loaded query={settings}>{(loaded) => <ResolversForm settings={loaded} />}</Loaded>;
}
