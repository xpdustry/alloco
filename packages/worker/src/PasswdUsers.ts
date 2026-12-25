/** Resolves an image's `USER` spec against the read-only mounted image's `/etc/passwd` and `/etc/group`. */
import * as NodeFS from "node:fs";

import { openRegular, Root } from "./SafeDirectoryTree.ts";
import { resolveInImage } from "./Seed.ts";
import type { ResolveUserJob } from "./WorkerJobs.ts";
import { isMissing, reasonOf, Refused } from "./WorkerRefusals.ts";

export const MAX_DATABASE_BYTES = 1024 * 1024;
const MAX_ID = 0xffff_fffe;

const NUMERIC = /^\d+$/u;

/** Parsed image `USER` spec (`""` -> root; numeric uid without group still requires `/etc/passwd` lookup for primary gid). */
export type UserSpec =
  | { readonly kind: "root" }
  | { readonly kind: "ids"; readonly uid: number; readonly gid: number }
  | { readonly kind: "named"; readonly user: string; readonly group: string | undefined };

export const parseUserSpec = (raw: string): UserSpec => {
  const spec = raw.trim();
  const colon = spec.indexOf(":");
  const user = colon === -1 ? spec : spec.slice(0, colon);
  const given = colon === -1 ? "" : spec.slice(colon + 1);
  const group = given === "" ? undefined : given;
  if (user === "" || user === "root" || (NUMERIC.test(user) && Number(user) === 0)) {
    return { kind: "root" };
  }
  if (NUMERIC.test(user) && group !== undefined && NUMERIC.test(group)) {
    return { kind: "ids", uid: Number(user), gid: Number(group) };
  }
  return { kind: "named", user, group };
};

interface Account {
  readonly name: string;
  readonly id: number;
  readonly gid: number;
}

const isId = (field: string | undefined): field is string =>
  field !== undefined && NUMERIC.test(field) && Number(field) <= MAX_ID;

const entriesOf = (text: string, primary: boolean): ReadonlyArray<Account> =>
  text.split("\n").flatMap((raw): Array<Account> => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line.startsWith("#") || line.startsWith("+") || line.startsWith("-")) {
      return [];
    }
    const [name = "", , id, gid] = line.split(":");
    if (name === "" || !isId(id)) return [];
    if (!primary) return [{ name, id: Number(id), gid: Number(id) }];
    return isId(gid) ? [{ name, id: Number(id), gid: Number(gid) }] : [];
  });

export const readDatabaseFile = (fd: number, path: string): string => {
  const stat = NodeFS.fstatSync(fd);
  if (!stat.isFile()) throw new Refused(`${path} is not a regular file in the image`);
  const tooLarge = () => new Refused(`${path} holds more than ${MAX_DATABASE_BYTES} bytes`);
  if (stat.size > MAX_DATABASE_BYTES) throw tooLarge();
  const buffer = Buffer.alloc(MAX_DATABASE_BYTES + 1);
  let length = 0;
  while (length < buffer.length) {
    const read = NodeFS.readSync(fd, buffer, length, buffer.length - length, null);
    if (read === 0) break;
    length += read;
  }
  if (length > MAX_DATABASE_BYTES) throw tooLarge();
  return buffer.subarray(0, length).toString("utf8");
};

const readDatabase = (image: Root, path: string): string => {
  let found: string;
  try {
    found = resolveInImage(image, path);
  } catch (error) {
    if (error instanceof Refused) throw error;
    if (isMissing(error)) return "";
    throw new Refused(`${path} cannot be read in the image: ${reasonOf(error)}`);
  }
  const fd = openRegular(image, found);
  if (fd === undefined) throw new Refused(`${path} is not a regular file in the image`);
  try {
    return readDatabaseFile(fd, path);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const EXPLICIT = "run the server as an explicit numeric uid and gid instead";

export type Databases = (path: "/etc/passwd" | "/etc/group") => string;

export interface UserIds {
  readonly uid: number;
  readonly gid: number;
}

const idOf = (value: number, what: string): number => {
  if (value > MAX_ID) throw new Refused(`the image's ${what} is out of the id range: ${EXPLICIT}`);
  return value;
};

const userOf = (user: string, read: Databases): { readonly uid: number; readonly gid?: number } => {
  if (NUMERIC.test(user)) {
    const uid = idOf(Number(user), `user ${user}`);
    const account = entriesOf(read("/etc/passwd"), true).find((entry) => entry.id === uid);
    return account === undefined ? { uid } : { uid, gid: account.gid };
  }
  const account = entriesOf(read("/etc/passwd"), true).find((entry) => entry.name === user);
  if (account === undefined) {
    throw new Refused(`the image's /etc/passwd does not have a user ${user}: ${EXPLICIT}`);
  }
  return { uid: account.id, gid: account.gid };
};

const groupOf = (group: string, read: Databases): number => {
  if (NUMERIC.test(group)) return idOf(Number(group), `group ${group}`);
  const named = entriesOf(read("/etc/group"), false).find((entry) => entry.name === group);
  if (named === undefined) {
    throw new Refused(`the image's /etc/group does not have a group ${group}: ${EXPLICIT}`);
  }
  return named.id;
};

export const resolveUserWith = (raw: string, read: Databases): UserIds => {
  const spec = parseUserSpec(raw);
  if (spec.kind === "root") return { uid: 0, gid: 0 };
  if (spec.kind === "ids") {
    return { uid: idOf(spec.uid, `user ${raw}`), gid: idOf(spec.gid, `group ${raw}`) };
  }
  const user = userOf(spec.user, read);
  const gid = spec.group === undefined ? (user.gid ?? user.uid) : groupOf(spec.group, read);
  return { uid: user.uid, gid };
};

export const resolveUser = (job: ResolveUserJob): UserIds => {
  let image: Root | undefined;
  try {
    return resolveUserWith(job.user, (path) =>
      readDatabase((image ??= Root.open(job.image)), path),
    );
  } finally {
    image?.close();
  }
};
