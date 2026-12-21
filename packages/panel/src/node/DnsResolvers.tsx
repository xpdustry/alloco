import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { domainSettingsQuery, useUpdateDomainSettings } from "../api/network.ts";
import { same, useEdit } from "../api/seen.ts";
import { Input } from "../ui/Field.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";

interface Draft {
  readonly resolvers: string;
}

const draftOf = (settings: Schemas["DomainSettings"]): Draft => ({
  resolvers: settings.dnsResolvers.join(", "),
});

const resolversOf = (text: string) =>
  text
    .split(/[\s,]+/u)
    .map((each) => each.trim())
    .filter(Boolean);

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

/** Whether `text` spells an IPv4 or IPv6 address (with any zone), as the node reads one. */
const isAddress = (text: string) =>
  IPV4.test(text) ||
  (text.includes(":") && URL.canParse(`http://[${text.replace(/%[^%]+$/u, "")}]/`));

/** Why the resolvers typed cannot be saved, naming the first that is not an address. */
const resolversProblem = (resolvers: ReadonlyArray<string>) => {
  if (resolvers.length === 0 || resolvers.length > 4) return "List one to four resolver addresses.";
  const wrong = resolvers.find((each) => !isAddress(each));
  return wrong === undefined ? null : `${wrong} is not an IP address.`;
};

function ResolversForm({ settings }: { readonly settings: Schemas["DomainSettings"] }) {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const save = useUpdateDomainSettings();
  const edit = useEdit(settings, draftOf);
  const resolvers = resolversOf(edit.value.resolvers);
  const problem = resolversProblem(resolvers);
  const dirty = !same(resolvers, edit.base.dnsResolvers);
  const shown = dirty ? problem : null;
  return (
    <SettingsGroup
      title="Domain DNS checks"
      description="Approve domains in organisation settings to skip TXT verification."
    >
      <SettingsForm
        name="Domain DNS checks"
        dirty={dirty}
        problem={shown}
        moved={edit.moved}
        save={save}
        onSave={() =>
          save.mutateAsync(
            { revision: edit.revision, dnsResolvers: resolvers },
            { onSuccess: edit.restart },
          )
        }
        onReset={edit.restart}
      >
        <FieldRow
          label="Fallback DNS resolvers"
          description="Enter one to four IP addresses to use when the zone’s nameservers are unreachable."
          error={shown}
          value={
            gate.state === "denied" ? (
              <span className="font-mono text-xs">{edit.value.resolvers}</span>
            ) : undefined
          }
        >
          {(id, describedBy) => (
            <Input
              id={id}
              className="font-mono"
              aria-describedby={describedBy}
              aria-invalid={shown !== null || undefined}
              autoComplete="off"
              spellCheck={false}
              disabled={!gate.allowed}
              value={edit.value.resolvers}
              onChange={(event) => edit.set({ resolvers: event.target.value })}
            />
          )}
        </FieldRow>
      </SettingsForm>
    </SettingsGroup>
  );
}

export function DnsResolvers() {
  const settings = useQuery(domainSettingsQuery);
  return <Loaded query={settings}>{(loaded) => <ResolversForm settings={loaded} />}</Loaded>;
}
