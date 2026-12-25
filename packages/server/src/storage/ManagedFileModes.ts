import { FileMode } from "@alloco/contract";

/** A plain rendering: owned by root, readable by anyone in the container. */
const PLAIN = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });

const PLAIN_EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

/** A rendering that contains a secret: readable only by the unit's user, and read-only. */
const SECRET = FileMode.of({ owner: { r: true } });

const SECRET_EXECUTABLE = FileMode.of({ owner: { r: true, x: true } });

/**
 * In a shared volume, the share group can also read a secret, since its servers run in that group.
 */
const SHARED_SECRET = FileMode.of({ owner: { r: true }, group: { r: true } });

const SHARED_SECRET_EXECUTABLE = FileMode.of({
  owner: { r: true, x: true },
  group: { r: true, x: true },
});

export const modeOf = (executable: boolean, containsSecret: boolean): FileMode.FileMode => {
  if (containsSecret) return executable ? SECRET_EXECUTABLE : SECRET;
  return executable ? PLAIN_EXECUTABLE : PLAIN;
};

export const volumeModeOf = (executable: boolean, containsSecret: boolean, shared: boolean) => {
  if (!shared) return modeOf(executable, containsSecret);
  if (containsSecret) return executable ? SHARED_SECRET_EXECUTABLE : SHARED_SECRET;
  return FileMode.withGroupWrite(modeOf(executable, false));
};
