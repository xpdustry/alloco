import type { Files } from "@alloco/contract";

type Mounts = Files.FileRoots["mounts"];

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

export const joinPath = (folder: string, name: string) =>
  name === "" ? folder : folder === "/" ? `/${name}` : `${folder}/${name}`;

/** Whether a dotted name is left out while hidden files are. */
export const hides = (path: string, kept: ReadonlyArray<string>) =>
  nameOf(path).startsWith(".") &&
  !kept.some((each) => each === path || each.startsWith(`${path}/`));

export const holds = (folder: string, path: string) =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const mountAt = (mounts: Mounts, path: string) =>
  mounts
    .filter(({ target }) => holds(target, path))
    .toSorted((a, b) => b.target.length - a.target.length)[0];

export const volumeAt = (mounts: Mounts, path: string) => mountAt(mounts, path)?.volumeId ?? null;

export const isWritable = (mounts: Mounts, path: string) =>
  mountAt(mounts, path)?.readOnly === false;

export const crumbsOf = (root: string, path: string) => {
  const parts = path
    .slice(root.length)
    .split("/")
    .filter((part) => part !== "");
  return parts.map((name, index) => ({
    name,
    path: joinPath(root, parts.slice(0, index + 1).join("/")),
  }));
};

export const newNameProblem = (
  name: string,
  taken: ReadonlyArray<Pick<Files.FileEntry, "name">>,
): string | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "Enter a name.";
  if (trimmed.includes("/")) return "Name cannot contain a slash.";
  if (trimmed === "." || trimmed === "..") return "Name cannot be . or ..";
  if (trimmed.includes("\0")) return "Name cannot contain a NUL character.";
  return taken.some((entry) => entry.name === trimmed)
    ? "An item with that name already exists in this folder."
    : null;
};

export const movesInto = (
  mounts: Mounts,
  paths: ReadonlyArray<string>,
  folder: string,
): ReadonlyArray<Files.FileRename> | null => {
  const volume = volumeAt(mounts, folder);
  const refused =
    !isWritable(mounts, folder) ||
    paths.some(
      (path) =>
        !isWritable(mounts, path) ||
        volumeAt(mounts, path) !== volume ||
        mounts.some(({ target }) => target === path) ||
        holds(path, folder),
    );
  if (refused) return null;
  const moves = paths
    .filter((path) => parentOf(path) !== folder)
    .map((path) => ({ from: path, to: joinPath(folder, nameOf(path)) }));
  return moves.length === 0 ? null : moves;
};

const SHELL_PROFILE = /^\.(?:bashrc|bash_profile|bash_aliases|profile|zshrc|zprofile|zshenv)$/u;
const SHELL_EXTENSION = /\.(?:sh|bash|zsh)$/iu;
const SHELL_INTERPRETER = /^(?:sh|bash|zsh|dash|ash|ksh|mksh)$/u;

export const isShellScript = (path: string, content: string) => {
  if (!content.startsWith("#!")) {
    const base = nameOf(path);
    return SHELL_EXTENSION.test(base) || SHELL_PROFILE.test(base);
  }
  const end = content.indexOf("\n");
  const [command = "", ...args] = content
    .slice(2, end < 0 ? undefined : end)
    .trim()
    .split(/\s+/u);
  const interpreter = nameOf(command);
  if (interpreter !== "env") return SHELL_INTERPRETER.test(interpreter);
  const program = args.find((arg) => !arg.startsWith("-") && !arg.includes("="));
  return program !== undefined && SHELL_INTERPRETER.test(nameOf(program));
};
