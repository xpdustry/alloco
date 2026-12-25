import { type Databases, readDatabaseFile } from "@alloco/worker/PasswdUsers.ts";
import { Refused } from "@alloco/worker/WorkerRefusals.ts";

import * as Native from "./Native.ts";

/** Reads an image's user databases as the image sees them: its symlinks never lead out of `root`. */
export const databases =
  (libc: Native.ContainerLibc, root: Native.DirFd): Databases =>
  (path) => {
    const opened = libc.openInRoot(root, path);
    if (!opened.ok) {
      if (opened.errno === Native.ENOENT || opened.errno === Native.ENOTDIR) return "";
      throw new Refused(`${path} cannot be read in the image: ${Native.errnoName(opened.errno)}`);
    }
    try {
      return readDatabaseFile(opened.value, path);
    } finally {
      libc.close(opened.value);
    }
  };
