/** Supplies operator fix hints for `boot.refused` errors whose own messages do not include one. */
const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";

const operationOf = (error: unknown) =>
  typeof error === "object" && error !== null && "operation" in error
    ? String(error.operation)
    : undefined;

export const fixOf = (error: unknown): string | undefined => {
  switch (tagOf(error)) {
    case "StoreError":
      return operationOf(error) === "migrate"
        ? "This build cannot migrate the database. Run the previous build or restore one of its backups with `alloco recover restore-db`. Updates roll back automatically."
        : undefined;
    case "StoreFull":
      return "Free up space on the data directory's filesystem (`df -h`), then start alloco again.";
    case "LockHeld":
      return "Another alloco instance is using this data directory. Run `alloco-node list` to find it. Run only one instance per data directory.";
    default:
      return undefined;
  }
};
