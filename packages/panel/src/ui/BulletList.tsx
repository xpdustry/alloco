export function BulletList({
  lines,
  label,
}: {
  readonly lines: ReadonlyArray<string>;
  readonly label?: string;
}) {
  return (
    <ul
      aria-label={label}
      className="flex list-disc flex-col gap-1.5 pl-4 text-left text-sm text-foreground"
    >
      {lines.map((line) => (
        <li key={line} className="wrap-anywhere">
          {line}
        </li>
      ))}
    </ul>
  );
}
