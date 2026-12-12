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

/** Keep the initial picks first without moving a row under the pointer on every toggle.
 * A server removed from the live list must stay available to uncheck. */
export const orderOptions = (
  servers: ReadonlyArray<OrderedServer>,
  basis: Pick<OrderedServer, "id" | "startsAfter">,
  selected: ReadonlyArray<string>,
  shared: ReadonlySet<string>,
  outsideNames: ReadonlyMap<string, string>,
) => {
  const pinned = new Set(basis.startsAfter);
  const local = choicesFor(servers, basis.id).map(({ server, loops }) => ({
    id: server.id,
    name: server.name,
    project: server.project,
    loops,
  }));
  const remote = outsideChoices(servers, basis, [...shared, ...selected]).map((id) => ({
    id,
    name: outsideLabel(id, outsideNames.get(id), shared.has(id)),
    project: shared.has(id) ? "Shared with this organisation" : "",
    loops: false,
  }));
  return [...local, ...remote].sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
};

export const toggled = (selected: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
  selected.includes(id) ? selected.filter((each) => each !== id) : [...selected, id];

export const sameOrder = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id) => b.includes(id));
