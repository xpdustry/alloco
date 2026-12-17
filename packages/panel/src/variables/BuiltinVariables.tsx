import type { Schemas } from "../api/client.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { CopyableValue, CopyField } from "../ui/CopyButton.tsx";
import { Table, Td, Tr } from "../ui/DataTable.tsx";

type Builtin = Schemas["BuiltinVariable"];

/** A user variable overrides a template default. Fixed recipe values affect only the shell. */
export function BuiltinValue({
  row,
  picker = false,
}: {
  readonly row: Builtin;
  readonly picker?: boolean;
}) {
  const reason = row.overridden ? "Overridden by a variable" : row.unavailable;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {row.value === null || reason !== undefined ? (
        <span className="text-muted-foreground">{reason ?? "Unavailable"}</span>
      ) : picker ? (
        <code className="truncate text-muted-foreground">{row.value}</code>
      ) : (
        <CopyableValue
          what={`${row.key} value`}
          text={row.value}
          truncate
          className="max-md:min-h-9"
        />
      )}
      {row.fixed ? (
        <span className="text-muted-foreground">Recipe sets the environment value</span>
      ) : null}
    </div>
  );
}

export function BuiltinVariables({ rows }: { readonly rows: readonly Builtin[] }) {
  return (
    <Card className="@container min-w-0">
      <CardHeader
        title="Built-in variables"
        count={rows.length}
        description={
          <>
            Values for the next start. Use <code>{"{{NAME}}"}</code> in managed files or{" "}
            <code>$NAME</code> in shell scripts. Published recipe ports use{" "}
            <code className="wrap-anywhere">{"ALLOCO_PORT_<NAME>"}</code>.
          </>
        }
      />
      <Table
        columns={[{ label: "Name", className: "w-52 @2xl:w-3/10" }, "Value"]}
        className="table-fixed text-xs @max-xl:block @max-xl:[&>tbody]:block @max-xl:[&>thead]:hidden"
      >
        {rows.map((row) => (
          <Tr
            key={row.key}
            className="@max-xl:grid @max-xl:gap-y-0.5 @max-xl:px-4 @max-xl:py-1 @max-xl:[&>td]:h-auto @max-xl:[&>td]:min-w-0 @max-xl:[&>td]:px-0"
          >
            <Td className="max-md:[&_.copy-value]:min-h-10">
              <CopyField compact text={row.key} what={`${row.key} name`} />
            </Td>
            <Td className="py-1 @max-xl:pt-0">
              <BuiltinValue row={row} />
            </Td>
          </Tr>
        ))}
      </Table>
    </Card>
  );
}
