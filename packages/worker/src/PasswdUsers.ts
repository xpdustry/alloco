/** Resolves an image's `USER` against the `/etc/passwd` and `/etc/group` in it. */
import * as NodeFS from "node:fs";

import { openInRoot } from "./Libc.ts";
import { Root } from "./SafeDirectoryTree.ts";
import type { ResolveUserJob } from "./WorkerJobs.ts";
import { isMissing, reasonOf, Refused } from "./WorkerRefusals.ts";

const MAX_DATABASE_BYTES = 1024 * 1024;
const MAX_ID = 0xffff_fffe;
const NUMERIC = /^\d+$/u;
const EXPLICIT = "run the server as an explicit numeric uid and gid instead";

/** `named` needs the image's files: a numeric uid without a group takes its primary group there. */
export type UserSpec =
  | { readonly kind: "root" }
  | { readonly kind: "ids"; readonly uid: number; readonly gid: number }
  | { readonly kind: "named"; readonly user: string; readonly group: string | undefined };

export const parseUserSpec = (raw: string): UserSpec => {
  const [user = "", ...rest] = raw.trim().split(":");
  const group = rest.join(":");
  if (user === "" || user === "root" || /^0+$/u.test(user)) return { kind: "root" };
  return NUMERIC.test(user) && NUMERIC.test(group)
    ? { kind: "ids", uid: Number(user), gid: Number(group) }
    : { kind: "named", user, group: group === "" ? undefined : group };
};

export type Databases = (path: "/etc/passwd" | "/etc/group") => string;

export interface UserIds {
  readonly uid: number;
  readonly gid: number;
}

const idOf = (text: string | undefined) =>
  text !== undefined && NUMERIC.test(text) && Number(text) <= MAX_ID ? Number(text) : undefined;

/** Both files hold `name:password:id`, and `passwd` the primary group after it. */
const accountsOf = (text: string) =>
  text.split("\n").flatMap((line) => {
    const [name = "", , id, gid] = line.trimEnd().split(":");
    const found = idOf(id);
    return /^[^#+-]/u.test(name) && found !== undefined
      ? [{ name, id: found, gid: idOf(gid) }]
      : [];
  });

const lookUp = (wanted: string, path: "/etc/passwd" | "/etc/group", read: Databases) => {
  const numeric = NUMERIC.test(wanted);
  const id = idOf(wanted);
  if (numeric && id === undefined) {
    throw new Refused(`the image's id ${wanted} is out of range: ${EXPLICIT}`);
  }
  if (numeric && path === "/etc/group") return { id: Number(wanted), gid: undefined };
  const account = accountsOf(read(path)).find((entry) =>
    numeric ? entry.id === id : entry.name === wanted,
  );
  if (account !== undefined) return account;
  if (id !== undefined) return { id, gid: undefined };
  const what = path === "/etc/passwd" ? "user" : "group";
  throw new Refused(`the image's ${path} does not have a ${what} ${wanted}: ${EXPLICIT}`);
};

export const resolveUserWith = (raw: string, read: Databases): UserIds => {
  const spec = parseUserSpec(raw);
  if (spec.kind === "root") return { uid: 0, gid: 0 };
  if (spec.kind === "ids") {
    const none = () => "";
    return {
      uid: lookUp(String(spec.uid), "/etc/passwd", none).id,
      gid: lookUp(String(spec.gid), "/etc/group", none).id,
    };
  }
  const user = lookUp(spec.user, "/etc/passwd", read);
  const gid =
    spec.group === undefined ? (user.gid ?? user.id) : lookUp(spec.group, "/etc/group", read).id;
  return { uid: user.id, gid };
};

const { O_RDONLY, O_NONBLOCK } = NodeFS.constants;

const readDatabase = (image: Root, path: string): string => {
  let fd: number | undefined;
  try {
    fd = openInRoot(image.fd, path, O_RDONLY | O_NONBLOCK);
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) throw new Refused(`${path} is not a regular file in the image`);
    if (stat.size > MAX_DATABASE_BYTES) {
      throw new Refused(`${path} holds more than ${MAX_DATABASE_BYTES} bytes`);
    }
    return NodeFS.readFileSync(fd, "utf8");
  } catch (error) {
    if (isMissing(error)) return "";
    if (error instanceof Refused) throw error;
    throw new Refused(`${path} cannot be read in the image: ${reasonOf(error)}`);
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

export const resolveUser = (job: ResolveUserJob): UserIds => {
  const image = new Root(job.image);
  try {
    return resolveUserWith(job.user, (path) => readDatabase(image, path));
  } finally {
    image.close();
  }
};
