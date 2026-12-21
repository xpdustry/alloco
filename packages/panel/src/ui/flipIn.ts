/** `set` with `id` in it if it was out, and out of it if it was in. */
export const flipIn = <T>(set: ReadonlySet<T>, id: T): ReadonlySet<T> => {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
};
