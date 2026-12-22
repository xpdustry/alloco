import type { ReactNode } from "react";

/** What an opened log line holds: a name and its value on each row, on a phone too. */
export function LogFields({
  label,
  fields,
}: {
  readonly label?: string;
  readonly fields: ReadonlyArray<readonly [name: string, value: ReactNode]>;
}) {
  return (
    <dl aria-label={label} className="grid grid-cols-fields gap-x-4 gap-y-1.5 font-mono text-xs">
      {fields.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="min-w-18 wrap-anywhere text-muted-foreground">{name}</dt>
          <dd className="min-w-0 wrap-anywhere text-foreground/85">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
