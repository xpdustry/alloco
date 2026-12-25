import * as NodeFS from "node:fs";

const { S_IRWXU, S_IRWXG, S_IRWXO, S_IRGRP, S_IWGRP } = NodeFS.constants;

export const SETUID = 0o4000;
export const SETGID = 0o2000;
export const STICKY = 0o1000;
export const PERMISSIONS = S_IRWXU | S_IRWXG | S_IRWXO;
export const MODE_BITS = PERMISSIONS | SETUID | SETGID | STICKY;
export const OWNER_ALL = S_IRWXU;
export const SHARED_DIR = S_IRWXU | S_IRWXG | SETGID;
export const SHARED_FILE = S_IRGRP | S_IWGRP;
export const EXECUTE_ANY = 0o111;

// Stage directories/files private and writable first; apply final modes after children land.
export const STAGED_DIR = 0o700;
export const STAGED_FILE = 0o600;
export const IMPLICIT_DIR = 0o755;
export const PLAIN_FILE = 0o644;
export const NEW_FILE = 0o666;
export const SYMLINK_PERMISSIONS = 0o777;
// Linux `open(2)` flags missing from `node:fs.constants` (identical on x86_64 and arm64).
export const O_PATH = 0o10_000_000;
export const O_CLOEXEC = 0o2_000_000;
