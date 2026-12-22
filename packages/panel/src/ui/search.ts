import { useRef, useState } from "react";

/** Typing pauses this long before the search runs; Enter and clearing run it at once. */
const SEARCH_PAUSE_MS = 250;

/** The search as typed, and the one running: typing runs it after a pause, Enter at once. */
export const useSearch = () => {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  const run = (text: string) => {
    clearTimeout(pause.current);
    setSearch(text.trim());
  };
  const type = (text: string) => {
    setDraft(text);
    clearTimeout(pause.current);
    if (text.trim() === "") setSearch("");
    else pause.current = setTimeout(() => setSearch(text.trim()), SEARCH_PAUSE_MS);
  };
  const clear = () => {
    setDraft("");
    run("");
  };
  return { draft, search, type, run: () => run(draft), clear };
};
