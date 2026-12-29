import * as Arr from "effect/Array";

/** The host commands that remove containers alloco leaves to a person. `ctr` only knows their IDs. */
export const removal = (ids: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(ids, (id) => `ctr -n alloco task rm -f ${id}; ctr -n alloco container rm ${id}`),
    "; ",
  );

/** Removes a stopped container. `ctr` refuses while it runs. */
export const removalOfStopped = (id: string) => `ctr -n alloco container rm ${id}`;
