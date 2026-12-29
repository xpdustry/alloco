export const PERMISSIONS = 0o777;
/** Setuid, setgid and sticky bits included. */
export const MODE_BITS = 0o7777;
export const OWNER_ALL = 0o700;
/** What a folder keeps from a backup: a setgid or sticky bit means something there. */
export const SHARED_DIR = 0o2770;
export const SHARED_FILE = 0o060;
/** Entries are staged private and writable. Their own modes land after their contents. */
export const STAGED_DIR = 0o700;
export const STAGED_FILE = 0o600;
export const IMPLICIT_DIR = 0o755;
export const PLAIN_FILE = 0o644;
export const NEW_FILE = 0o666;
// Linux `open(2)` flags `node:fs` does not name, the same on x86_64 and arm64.
export const O_PATH = 0o10_000_000;
export const O_CLOEXEC = 0o2_000_000;
