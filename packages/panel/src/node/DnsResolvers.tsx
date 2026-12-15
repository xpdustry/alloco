import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { domainSettingsQuery, useUpdateDomainSettings } from "../api/network.ts";
import { same, useEdit } from "../api/seen.ts";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";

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
  const changed = !edit.moved && !same(edit.value, draftOf(edit.base));
  const shown = same(edit.value, draftOf(edit.base)) ? null : problem;
  return (
    <Card>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (problem !== null || !changed) return;
          save.mutate(
            { revision: edit.revision, dnsResolvers: resolvers },
            { onSuccess: edit.restart },
          );
        }}
      >
        <CardHeader
          title="Domain DNS checks"
          description="Approve domains in organisation settings to skip TXT verification."
        />
        <CardBody className="flex flex-col gap-4">
          <Field
            label="Fallback DNS resolvers"
            hint="Enter one to four IP addresses to use when the zone’s nameservers are unreachable."
            error={shown}
            className="max-w-md"
          >
            {(id, hint) => (
              <Input
                id={id}
                className="font-mono"
                aria-describedby={hint}
                aria-invalid={shown !== null || undefined}
                autoComplete="off"
                spellCheck={false}
                disabled={!gate.allowed}
                value={edit.value.resolvers}
                onChange={(event) => edit.set({ resolvers: event.target.value })}
              />
            )}
          </Field>
          <ChangedSince moved={edit.moved} onRestart={edit.restart} />
          <ProblemBanner error={save.error} />
        </CardBody>
        {gate.state === "denied" ? null : (
          <div className="flex justify-end border-t bg-muted/30 px-4 py-3">
            <GatedButton
              gate={gate}
              type="submit"
              variant="default"
              loading={save.isPending}
              disabled={!changed || problem !== null}
            >
              Save
            </GatedButton>
          </div>
        )}
      </form>
    </Card>
  );
}

export function DnsResolvers() {
  const settings = useQuery(domainSettingsQuery);
  return <Loaded query={settings}>{(loaded) => <ResolversForm settings={loaded} />}</Loaded>;
}
