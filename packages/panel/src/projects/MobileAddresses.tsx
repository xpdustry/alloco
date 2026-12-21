import { ArrowRight, ChevronRight } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Group } from "../ui/Group.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { AddressLine, useAddressRead, type Address } from "../units/Addresses.tsx";
import { KindTile } from "../units/UnitState.tsx";
import { Reach } from "./AddressesGrid.tsx";

function Endpoint({ address }: { readonly address: Address }) {
  const mapped = address.port !== null && !address.text.endsWith(`:${address.port}`);
  return (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-2 gap-y-1 py-1 text-xs pointer-coarse:min-h-11">
      <AddressLine address={address} className="min-w-0 flex-1 basis-32" />
      {address.kind === "domain" ? <Reach address={address} /> : null}
      {mapped || address.protocol !== null ? (
        <span className="ml-auto flex items-center gap-1.5 font-mono text-2xs text-muted-foreground uppercase tabular-nums">
          {mapped ? (
            <>
              <ArrowRight aria-hidden className="size-3" />
              <span className="sr-only">Container port</span>
              {address.port}
            </>
          ) : null}
          <span>{address.protocol}</span>
        </span>
      ) : null}
    </div>
  );
}

function UnitAddressRows({ org, unit }: { readonly org: string; readonly unit: Schemas["Unit"] }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const { addresses, failure } = useAddressRead(unit, network.allowed);
  return (
    <li className="px-4 pt-1.5 pb-2">
      <Link
        to={paths.server(org, unit.id, "network")}
        className="flex min-h-11 items-center gap-2.5 text-sm font-semibold focus-ring-inset hover:text-foreground active:bg-accent"
      >
        <KindTile unit={unit} size="sm" className="size-7 rounded-lg [&_svg]:size-4" />
        <span className="min-w-0 flex-1 truncate">{unit.name}</span>
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
      </Link>
      {failure === null ? null : (
        <ProblemBanner
          title={`Some addresses for ${unit.name} could not be loaded`}
          error={failure.error}
          onRetry={failure.retry}
        />
      )}
      <div className="divide-y divide-border/50">
        {addresses.map((address) => (
          <Endpoint key={`${address.kind}:${address.text}`} address={address} />
        ))}
      </div>
    </li>
  );
}

export function MobileAddresses({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Schemas["Unit"]>;
}) {
  return (
    <Group icon="globe" title="Addresses">
      {units.length === 0 ? (
        <EmptyState icon="globe" title="No addresses" />
      ) : (
        <ul aria-label="Addresses" className="divide-y divide-border/60">
          {units.map((unit) => (
            <UnitAddressRows key={unit.id} org={org} unit={unit} />
          ))}
        </ul>
      )}
    </Group>
  );
}
