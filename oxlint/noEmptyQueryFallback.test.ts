import { describe } from "vitest";

import { noEmptyQueryFallback } from "./noEmptyQueryFallback.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noEmptyQueryFallback, { filename: "packages/panel/src/Example.tsx" });

describe("alloco/no-empty-query-fallback", () => {
  rule.invalid("reports a list read off a query", `const list = units.data?.units ?? [];`);

  rule.invalid("reports an inline query", `const n = useQuery(q).data?.count ?? 0;`);

  rule.invalid("reports an empty map", `const byId = query.data ?? new Map();`);

  rule.invalid("reports empty text", `const name = me.data?.person.id ?? "";`);

  rule.valid("allows a label standing in for a name", `const name = org.data?.name ?? "Home";`);

  rule.valid("allows fallbacks that read no query", `const list = unit.config?.mounts ?? [];`);

  rule.valid("allows the read model", `const list = remoteOf(units, (data) => data.units);`);

  rule.valid("allows a read that went through remoteOf", `const list = dataOf(read) ?? [];`);

  rule.valid(
    "allows a field of a read that went through remoteOf",
    `const list = dataOf(read)?.units ?? [];`,
  );

  rule.invalid(
    "still reports a raw query read inside a call",
    `const list = holdersOf(memberships.data?.memberships ?? []);`,
  );
});
