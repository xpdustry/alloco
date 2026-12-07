const bracket = (host: string) =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const formatHostPort = (hostPort: number, addresses: ReadonlyArray<string>): string => {
  const first = addresses.map((address) => address.trim()).find((address) => address !== "");
  return first === undefined ? `:${hostPort}` : `${bracket(first)}:${hostPort}`;
};
