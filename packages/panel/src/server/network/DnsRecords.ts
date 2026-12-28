import type { Html } from "effect/ui/html";

import { CopyValue } from "../../ui/CopyValue.ts";
import type { DnsRecord } from "./unitDomainDraft.ts";

/** The records to create at a DNS provider. Each name and value can be copied on its own. */
export const UnitDnsRecords = <M>(h: Html.H<M>, key: string, records: ReadonlyArray<DnsRecord>) => {
  const part = (type: DnsRecord["type"], name: "name" | "value", text: string) =>
    h.span.class("min-w-0 sm:flex-1").children(
      h.span.class("sr-only").children(name === "name" ? "Name: " : "Value: "),
      CopyValue(h, {
        key: `${key}-${type}-${name}`,
        props: { text, what: `${type} record ${name}`, long: "unfold" },
      }),
    );
  return h.div.class("flex flex-col gap-1.5").children(
    h.div
      .class("hidden gap-x-3 text-2xs text-muted-foreground sm:flex")
      .attr("aria-hidden", "true")
      .children(
        h.span.class("w-10 shrink-0").children("Type"),
        h.span.class("flex-1").children("Name"),
        h.span.class("flex-1").children("Value"),
      ),
    h.ul.class("flex flex-col").children(
      records.map(({ type, name, value }) =>
        h.li
          .key(`${type} ${name}`)
          .class("flex items-start gap-x-3 py-1 font-mono text-xs")
          .children(
            h.span.class("w-10 shrink-0 pt-1 text-muted-foreground").children(type),
            h.span
              .class("flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row")
              .children(part(type, "name", name), part(type, "value", value)),
          ),
      ),
    ),
  );
};
