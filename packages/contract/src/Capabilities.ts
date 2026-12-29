/**
 * Linux capabilities a process may add back over alloco's `CapDrop: ALL`: enough to bind low ports
 * and to let a stock image's entrypoint chown its data and drop to its own user.
 */
export const UNIT_CAPABILITIES = [
  "NET_BIND_SERVICE",
  "CHOWN",
  "SETUID",
  "SETGID",
  "DAC_OVERRIDE",
  "FOWNER",
] as const;
