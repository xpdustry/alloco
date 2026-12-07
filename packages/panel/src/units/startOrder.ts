export interface OrderedServer {
  readonly id: string;
  readonly name: string;
  readonly project: string;
  readonly startsAfter: ReadonlyArray<string>;
}

export const waitingOn = (servers: ReadonlyArray<OrderedServer>, unit: string): Set<string> => {
  const waiters = new Map<string, Array<string>>();
  for (const server of servers) {
    for (const after of server.startsAfter) {
      waiters.set(after, [...(waiters.get(after) ?? []), server.id]);
    }
  }
  const found = new Set<string>();
  const queue = [unit];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const waiter of waiters.get(next) ?? []) {
      if (waiter === unit || found.has(waiter)) continue;
      found.add(waiter);
      queue.push(waiter);
    }
  }
  return found;
};

export const startsBefore = (
  servers: ReadonlyArray<OrderedServer>,
  unit: string,
): ReadonlyArray<OrderedServer> => servers.filter((server) => server.startsAfter.includes(unit));

export interface OrderChoice {
  readonly server: OrderedServer;
  readonly loops: boolean;
}

export const choicesFor = (
  servers: ReadonlyArray<OrderedServer>,
  unit: string,
): ReadonlyArray<OrderChoice> => {
  const loops = waitingOn(servers, unit);
  return servers
    .filter((server) => server.id !== unit)
    .toSorted((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name))
    .map((server) => ({ server, loops: loops.has(server.id) }));
};

export const outsideOrder = (
  servers: ReadonlyArray<OrderedServer>,
  unit: { readonly id: string; readonly startsAfter: ReadonlyArray<string> },
): ReadonlyArray<string> => {
  const listed = new Set(servers.map((server) => server.id));
  return unit.startsAfter.filter((id) => id !== unit.id && !listed.has(id));
};

export const outsideChoices = (
  servers: ReadonlyArray<OrderedServer>,
  unit: { readonly id: string; readonly startsAfter: ReadonlyArray<string> },
  shared: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const listed = new Set(servers.map((server) => server.id));
  const offered = shared.filter((id) => id !== unit.id && !listed.has(id));
  return [...new Set([...outsideOrder(servers, unit), ...offered])];
};

export const outsideLabel = (id: string, name: string | undefined, shared = false) =>
  name ?? (shared ? `Shared server (${id})` : `Shared or unavailable server (${id})`);

export const toggled = (selected: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
  selected.includes(id) ? selected.filter((each) => each !== id) : [...selected, id];

export const sameOrder = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id) => b.includes(id));
