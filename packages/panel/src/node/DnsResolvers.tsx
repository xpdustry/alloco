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

function ResolversForm({ settings }: { readonly settings: Schemas["DomainSettings"] }) {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const save = useUpdateDomainSettings();
  const edit = useEdit(settings, draftOf);
  const resolvers = resolversOf(edit.value.resolvers);
  const problem =
    resolvers.length === 0 || resolvers.length > 4 ? "List one to four resolver addresses." : null;
  const changed = !edit.moved && !same(edit.value, draftOf(edit.base));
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
          description="Every hostname is checked against public DNS before it routes. To let an organisation skip the TXT record, approve its domains in its settings."
        />
        <CardBody className="flex flex-col gap-4">
          <Field
            label="Fallback DNS resolvers"
            hint="Asked when a zone's own nameservers cannot be. One to four IP addresses."
            error={edit.value.resolvers === "" ? null : problem}
            className="max-w-md"
          >
            {(id, hint) => (
              <Input
                id={id}
                className="font-mono"
                aria-describedby={hint}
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
