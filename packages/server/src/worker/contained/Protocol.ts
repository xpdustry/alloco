export const RESULT_PREFIX = "alloco-result ";
/** Before `{"done":n,"total":n}`, in bytes read: printed at most once for each percent. */
export const PROGRESS_PREFIX = "alloco-progress ";
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 2;
export const EXIT_DISK_FULL = 3;

/** Env var carrying the 32-byte hex HMAC key for authenticating Files merge journals. */
export const JOURNAL_KEY_ENV = "ALLOCO_JOURNAL_KEY";
