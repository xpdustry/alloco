/** What the person pinned, kept on the node so it follows them to every browser. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api, readQuery, send, type Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";

type PinList = Schemas["PinList"];
type Pin = Schemas["PinUpdate"]["pin"];

const NONE: ReadonlyArray<string> = [];

const pinsQuery = readQuery(keys.pins, (signal) => api.GET("/v1/me/pins", { signal }));

export const useProjectPins = (): ReadonlyArray<string> =>
  useQuery(pinsQuery).data?.projects ?? NONE;

/** The paths pinned in one server's files. */
export const useFilePins = (unit: string): ReadonlyArray<string> =>
  useQuery(pinsQuery).data?.files.flatMap((file) => (file.unitId === unit ? [file.path] : [])) ??
  NONE;

const sameAs = (pin: Pin) => (other: Pin) =>
  "projectId" in pin
    ? "projectId" in other && other.projectId === pin.projectId
    : "unitId" in other && other.unitId === pin.unitId && other.path === pin.path;

const isPinned = (list: PinList, pin: Pin) =>
  "projectId" in pin ? list.projects.includes(pin.projectId) : list.files.some(sameAs(pin));

const withPin = (list: PinList, pin: Pin, pinned: boolean): PinList => {
  if (isPinned(list, pin) === pinned) return list;
  if ("projectId" in pin) {
    const others = list.projects.filter((project) => project !== pin.projectId);
    return { ...list, projects: pinned ? [...others, pin.projectId] : others };
  }
  const others = list.files.filter((file) => !sameAs(pin)(file));
  return { ...list, files: pinned ? [...others, pin] : others };
};

/** Pins what is not pinned and unpins what is, shown at once and taken back if the node refuses. */
export const useTogglePin = () => {
  const client = useQueryClient();
  const show = ({ pin, pinned }: Schemas["PinUpdate"]) =>
    client.setQueryData(pinsQuery.queryKey, (list) => list && withPin(list, pin, pinned));
  const { mutate } = useMutation({
    mutationKey: keys.pins,
    // One after another, so quick clicks reach the node in the order they were made.
    scope: { id: "pins" },
    mutationFn: (body: Schemas["PinUpdate"]) => send(api.PUT("/v1/me/pins", { body })),
    onMutate: async (change) => {
      // A read already under way would land without this change.
      await client.cancelQueries({ queryKey: keys.pins });
      show(change);
    },
    onError: (_error, { pin, pinned }) => {
      show({ pin, pinned: !pinned });
    },
    onSettled: () =>
      // Only the last of several is followed by a read that knows them all.
      client.isMutating({ mutationKey: keys.pins }) === 1
        ? client.invalidateQueries({ queryKey: keys.pins })
        : undefined,
  });
  return (pin: Pin) => {
    const list = client.getQueryData(pinsQuery.queryKey);
    // Until the pins are read, nobody knows which way to turn this one.
    if (list !== undefined) mutate({ pin, pinned: !isPinned(list, pin) });
  };
};

/** Pinned items first, in the order they were pinned, then the rest as listed. */
export const pinnedFirst = <T>(
  items: ReadonlyArray<T>,
  pins: ReadonlyArray<string>,
  idOf: (item: T) => string,
): ReadonlyArray<T> => [
  ...pins.flatMap((pin) => items.filter((item) => idOf(item) === pin)),
  ...items.filter((item) => !pins.includes(idOf(item))),
];
