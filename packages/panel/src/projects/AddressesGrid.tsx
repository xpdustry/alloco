import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Table, TableDetail, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import { type Address, AddressLine, useAddressRead } from "../units/Addresses.tsx";
import { KindTile } from "../units/UnitState.tsx";

export function Reach({ address }: { readonly address: Address }) {
  if (address.kind === "domain") {
    if (address.certificate === "failed")
      return <Badge variant="destructive-light">Certificate failed</Badge>;
    if (address.certificate === "waiting_for_dns")
      return <Badge variant="warning-light">Waiting for DNS</Badge>;
    if (address.redirects) return <Badge variant="outline">Redirect</Badge>;
    return address.certificate === "pending" ? (
      <Badge variant="info-light">Certificate pending</Badge>
    ) : (
      <Badge variant="success-light">HTTPS</Badge>
    );
  }
  return address.kind === "port" ? (
    <Badge variant="outline">Public port</Badge>
  ) : (
    <Badge variant="outline" className="border-dashed text-muted-foreground">
      Internal
    </Badge>
  );
}

function UnitRows({ org, unit }: { readonly org: string; readonly unit: Schemas["Unit"] }) {
  const network = useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } });
  const { addresses, failure } = useAddressRead(unit, network.allowed);
  const unread =
    failure === null ? null : (
      <TableDetail key="unread" columns={5} className="py-2">
        <ProblemBanner
          title={`Some addresses for ${unit.name} could not be loaded`}
          error={failure.error}
          onRetry={failure.retry}
        />
      </TableDetail>
    );
  return [
    unread,
    ...addresses.map((address) => (
      <Tr key={address.text}>
        <Td>
          <AddressLine address={address} />
        </Td>
        <Td>
          <Reach address={address} />
        </Td>
        <Td>
          <Link
            to={paths.server(org, unit.id, "network")}
            className="touch-pad flex min-w-0 items-center gap-2 hover:underline"
          >
            <KindTile unit={unit} size="sm" className="size-5 rounded [&_svg]:size-3" />
            <span className="min-w-0 break-words desk:truncate">{unit.name}</span>
          </Link>
        </Td>
        <Td className="text-right whitespace-nowrap tabular-nums">{address.port ?? ""}</Td>
        <Td className="whitespace-nowrap text-muted-foreground uppercase">
          {address.protocol ?? ""}
        </Td>
      </Tr>
    )),
  ];
}

export function AddressesGrid({
  org,
  units,
}: {
  readonly org: string;
  readonly units: ReadonlyArray<Schemas["Unit"]>;
}) {
  return (
    <Card>
      <CardHeader title="Addresses" />
      {units.length === 0 ? (
        <EmptyState icon="globe" title="No addresses" />
      ) : (
        <Table columns={["Address", "Access", "Server", { label: "Port", end: true }, "Protocol"]}>
          {units.map((unit) => (
            <UnitRows key={unit.id} org={org} unit={unit} />
          ))}
        </Table>
      )}
    </Card>
  );
}
