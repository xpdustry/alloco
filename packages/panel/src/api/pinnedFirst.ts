export const pinnedFirst = <T>(
  items: ReadonlyArray<T>,
  pins: ReadonlyArray<string>,
  idOf: (item: T) => string,
): ReadonlyArray<T> => [
  ...pins.flatMap((pin) => items.filter((item) => idOf(item) === pin)),
  ...items.filter((item) => !pins.includes(idOf(item))),
];
