import { useState } from "react";

import { flipIn } from "../ui/flipIn.ts";

/**
 * Which sections of a filtered list are open. At rest, each as the list starts it unless folded or
 * opened by hand. A filter opens every section it finds something in, and each new one starts so
 * again: what is folded meanwhile lasts until the filter changes, and what was folded or opened at
 * rest comes back once it is cleared.
 */
export const useFolds = (
  /** What the list is filtered by, as one word for all of it; `null` at rest. */
  filter: string | null,
) => {
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [shut, setShut] = useState<{
    readonly under: string | null;
    readonly sections: ReadonlySet<string>;
  }>({ under: filter, sections: new Set() });
  // A filter typed again after another is a new one: what was folded under it is forgotten.
  if (shut.under !== filter) setShut({ under: filter, sections: new Set() });
  return {
    /** `atRest`: whether the list starts this section open. */
    isOpen: (section: string, atRest: boolean) =>
      filter === null ? atRest !== flipped.has(section) : !shut.sections.has(section),
    fold: (section: string) => {
      if (filter === null) setFlipped(flipIn(flipped, section));
      else setShut({ under: filter, sections: flipIn(shut.sections, section) });
    },
  };
};
