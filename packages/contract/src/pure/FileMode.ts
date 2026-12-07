/**
 * Unix permission bits, built from named read/write/execute slots rather than raw integers.
 * Zero imports: the panel bundles this without the Effect runtime.
 *
 * `FileMode` is the 9 permission bits (`0` to `0o777`) alloco gives a file or directory.
 * `DirectoryMode` adds the setgid bit (`0o2000`) a shared directory sets so new entries keep its group.
 * `TmpfsMode` adds the sticky bit (`0o1000`) a shared tmpfs such as `/tmp` needs.
 */

declare const FileModeBrand: unique symbol;
declare const DirectoryModeBrand: unique symbol;
declare const TmpfsModeBrand: unique symbol;

export type FileMode = number & { readonly [FileModeBrand]: "FileMode" };
export type DirectoryMode = number & { readonly [DirectoryModeBrand]: "DirectoryMode" };
export type TmpfsMode = number & { readonly [TmpfsModeBrand]: "TmpfsMode" };

/** Permissions for one class; omitted bits default to off. */
export interface Permissions {
  readonly r?: boolean;
  readonly w?: boolean;
  readonly x?: boolean;
}

export interface Classes {
  readonly owner: Permissions;
  readonly group?: Permissions;
  readonly other?: Permissions;
}

export interface DirectoryClasses extends Classes {
  readonly setgid?: boolean;
}

export interface TmpfsClasses extends Classes {
  readonly sticky?: boolean;
}

const PERMISSION_BITS = 0o777;
const GROUP_AND_OTHER_BITS = 0o077;
const GROUP_WRITE = 0o020;
const STICKY = 0o1000;
const SETGID = 0o2000;
const MAX_STAT_MODE = 0o177777;
/** Go `fs.FileMode` as returned by Docker's archive stat (type bits in upper bits). */
const MAX_GO_MODE = 0xffff_ffff;
const FILE_OCTAL = /^0[0-7]{3}$/u;
const TMPFS_OCTAL = /^[01][0-7]{3}$/u;

const isFileMode = (bits: number): bits is FileMode =>
  Number.isInteger(bits) && bits >= 0 && bits <= PERMISSION_BITS;

const isDirectoryMode = (bits: number): bits is DirectoryMode =>
  Number.isInteger(bits) &&
  bits >= 0 &&
  bits <= (SETGID | PERMISSION_BITS) &&
  (bits & STICKY) === 0;

/** Type guard for schemas decoding a numeric tmpfs mode. */
export const isTmpfsMode = (bits: number): bits is TmpfsMode =>
  Number.isInteger(bits) && bits >= 0 && bits <= (STICKY | PERMISSION_BITS);

/** Internal constructor for already-validated permission bits; out-of-range input is a bug. */
const fileMode = (bits: number): FileMode => {
  if (isFileMode(bits)) return bits;
  throw new RangeError(`${bits} is not a file mode`);
};

const directoryMode = (bits: number): DirectoryMode => {
  if (isDirectoryMode(bits)) return bits;
  throw new RangeError(`${bits} is not a directory mode`);
};

const tmpfsMode = (bits: number): TmpfsMode => {
  if (isTmpfsMode(bits)) return bits;
  throw new RangeError(`${bits} is not a tmpfs mode`);
};

const triplet = (permissions: Permissions = {}): number =>
  (permissions.r === true ? 4 : 0) +
  (permissions.w === true ? 2 : 0) +
  (permissions.x === true ? 1 : 0);

const bitsOf = (classes: Classes): number =>
  triplet(classes.owner) * 0o100 + triplet(classes.group) * 0o10 + triplet(classes.other);

/** `of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } })` is `0644`. */
export const of = (classes: Classes): FileMode => fileMode(bitsOf(classes));

const statMode = (stMode: number): number => {
  if (!Number.isInteger(stMode) || stMode < 0 || stMode > MAX_STAT_MODE) {
    throw new RangeError(`${stMode} is not a stat mode`);
  }
  return stMode;
};

/** The permission bits of a `stat` `st_mode`, dropping the file type and special bits. */
export const fromStat = (stMode: number): FileMode => fileMode(statMode(stMode) & PERMISSION_BITS);

/** Returns whether a `stat` `st_mode` grants no permissions to group or others (required for keys and databases). */
export const isPrivate = (stMode: number): boolean =>
  (statMode(stMode) & GROUP_AND_OTHER_BITS) === 0;

/** The permission bits of a Go `fs.FileMode`, dropping its type bits. */
export const fromGoMode = (goMode: number): FileMode => {
  if (!Number.isInteger(goMode) || goMode < 0 || goMode > MAX_GO_MODE) {
    throw new RangeError(`${goMode} is not a Go file mode`);
  }
  return fileMode(goMode % (PERMISSION_BITS + 1));
};

/** Returns `mode` with the group write bit set, for entries in shared volumes. */
export const withGroupWrite = (mode: FileMode): FileMode => fileMode(mode | GROUP_WRITE);

/** Parses a four-digit octal string such as `"0644"`; rejects special bits and invalid inputs. */
export const parseOctal = (input: unknown): FileMode | undefined =>
  typeof input === "string" && FILE_OCTAL.test(input)
    ? fileMode(Number.parseInt(input, 8))
    : undefined;

const octal = (bits: number) => bits.toString(8).padStart(4, "0");

/** `"0644"`. */
export const toOctal = (mode: FileMode): string => octal(mode);

const SYMBOLS = ["r", "w", "x"] as const;

/** `"rw-r--r--"`. */
export const toSymbolic = (mode: FileMode): string =>
  Array.from({ length: 9 }, (_, index) =>
    (mode >> (8 - index)) % 2 === 1 ? SYMBOLS[index % 3] : "-",
  ).join("");

/** `dirOf({ owner: all, group: all, other: { r: true, x: true }, setgid: true })` is `02775`. */
export const dirOf = (classes: DirectoryClasses): DirectoryMode =>
  directoryMode(bitsOf(classes) + (classes.setgid === true ? SETGID : 0));

/** `"2775"`. */
export const dirToOctal = (mode: DirectoryMode): string => octal(mode);

/** `tmpfsOf({ owner: all, group: all, other: all, sticky: true })` is `01777`, as `/tmp` is. */
export const tmpfsOf = (classes: TmpfsClasses): TmpfsMode =>
  tmpfsMode(bitsOf(classes) + (classes.sticky === true ? STICKY : 0));

/** Parses a four-digit tmpfs octal string (`"0755"` or `"1777"`); only the sticky special bit is allowed. */
export const parseTmpfsOctal = (input: unknown): TmpfsMode | undefined =>
  typeof input === "string" && TMPFS_OCTAL.test(input)
    ? tmpfsMode(Number.parseInt(input, 8))
    : undefined;

/** `"1777"`. */
export const tmpfsToOctal = (mode: TmpfsMode): string => octal(mode);
