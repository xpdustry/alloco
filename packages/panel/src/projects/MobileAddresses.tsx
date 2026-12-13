import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { AddressLine, useAddressRead } from "../units/Addresses.tsx";
import { KindTile } from "../units/UnitState.tsx";
import { Reach } from "./AddressesGrid.tsx";

function UnitAddressRows({ org, unit }: { readonly org: string; readonly unit: Schemas["Unit"] }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const { addresses, failure } = useAddressRead(unit, network.allowed);
  return (
    <>
      {failure === null ? null : (
        <li className="px-4 py-3">
          <ProblemBanner
            title={`Some addresses for ${unit.name} could not be loaded`}
            error={failure.error}
            onRetry={failure.retry}
          />
        </li>
      )}
      {addresses.map((address) => (
        <li key={`${unit.id}:${address.text}`} className="flex flex-col gap-1.5 px-4 py-3">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <AddressLine address={address} className="min-w-0 flex-1" />
            <Reach address={address} />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <Link
              to={paths.server(org, unit.id, "network")}
              className="flex min-w-0 items-center gap-1.5 hover:text-foreground"
            >
              <KindTile unit={unit} size="sm" className="size-4.5 rounded [&_svg]:size-3" />
              <span className="truncate">{unit.name}</span>
            </Link>
            {address.port !== null || address.protocol !== null ? (
              <span className="shrink-0 font-mono whitespace-nowrap uppercase tabular-nums">
                {[address.port, address.protocol].filter((part) => part !== null).join(" ")}
              </span>
            ) : null}
          </div>
        </li>
      ))}
    </>
  );
}

export function MobileAddresses({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Schemas["Unit"]>;
}) {
  if (units.length === 0) {
    return <EmptyState icon="globe" title="No addresses" className="px-4 py-10" />;
  }
  return (
    <ul aria-label="Addresses" className="divide-y border-b pb-8">
      {units.map((unit) => (
        <UnitAddressRows key={unit.id} org={org} unit={unit} />
      ))}
    </ul>
  );
}
