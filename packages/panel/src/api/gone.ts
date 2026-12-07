/**
 * Tracks resources being deleted or deleted by this client. createQueryClient checks this before
 * every fetch to suppress refetches into 404s; failed or 202-pending deletes release the lock.
 */
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

type Gone = "deleting" | "deleted";

const registries = new WeakMap<QueryClient, Map<string, Gone>>();

const registryOf = (client: QueryClient) => {
  const found = registries.get(client);
  if (found !== undefined) return found;
  const made = new Map<string, Gone>();
  registries.set(client, made);
  return made;
};

const mentions = (id: string) => (query: Query) => query.queryKey.includes(id);

export const readsGone = (client: QueryClient, key: QueryKey) => {
  const registry = registries.get(client);
  return (
    registry !== undefined && key.some((part) => typeof part === "string" && registry.has(part))
  );
};

export const deleted = (client: QueryClient, id: string) =>
  registries.get(client)?.get(id) === "deleted";

export const deleting = (client: QueryClient, id: string) => {
  registryOf(client).set(id, "deleting");
  void client.cancelQueries({ predicate: mentions(id) });
};

export const confirmDeleted = (client: QueryClient, id: string) => {
  registryOf(client).set(id, "deleted");
};

export const giveBack = (client: QueryClient, id: string) => {
  registryOf(client).delete(id);
  void client.invalidateQueries({ predicate: mentions(id) });
};
