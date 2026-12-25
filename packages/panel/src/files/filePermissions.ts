import { FileMode, type Files } from "@alloco/contract";

export interface PermissionsView {
  readonly summary: string;
  readonly symbols: string;
  readonly classes: ReadonlyArray<{ readonly who: string; readonly rights: string }>;
}

const rightsOf = (bits: string, directory: boolean) => {
  const labels = directory
    ? ["List", bits.includes("x") ? "write" : "write (requires enter)", "enter"]
    : ["Read", "write", "run"];
  const held = labels.filter((_, index) => bits[index] !== "-").join(", ");
  return held === "" ? "None" : `${held.charAt(0).toUpperCase()}${held.slice(1)}`;
};

const summaryOf = (symbols: string, directory: boolean) => {
  const group = symbols.slice(3, 6);
  const others = symbols.slice(6);
  if (symbols === "---------") return "No access";
  if (group === "---" && others === "---") return "Owner only";
  if (directory && [others, group].some((bits) => bits.includes("w") && !bits.includes("x")))
    return "Custom";
  if (others.includes("w")) return "Others can write";
  if (group.includes("w")) return "Group can write";
  if (others === "r-x") return directory ? "Others can browse" : "Others can run";
  if (others === "r--") return directory ? "Others can list" : "Others can read";
  if (others !== "---") return "Custom";
  if (group === "r-x") return directory ? "Group can browse" : "Group can run";
  if (group === "r--") return directory ? "Group can list" : "Group can read";
  return "Custom";
};

export const permissionsOf = ({
  mode,
  type,
}: Pick<Files.FileEntry, "mode" | "type">): PermissionsView | null => {
  const bits = FileMode.parseOctal(mode);
  if (bits === undefined) return null;
  const symbols = FileMode.toSymbolic(bits);
  const directory = type === "directory";
  return {
    summary: type === "symlink" ? "Link mode" : summaryOf(symbols, directory),
    symbols,
    classes: ["Owner", "Group", "Others"].map((who, index) => ({
      who,
      rights: rightsOf(symbols.slice(index * 3, index * 3 + 3), directory),
    })),
  };
};
