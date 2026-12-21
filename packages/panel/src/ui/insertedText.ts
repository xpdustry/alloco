import { insertedIn, type Pasted } from "./valueRows.ts";

/** What is about to go into an input, before it loses its line breaks to the one line there is. */
const coming = new WeakMap<EventTarget, Pasted>();

/** Notes what is typed, dropped or inserted into the inputs of `list`. For its `ref`. */
export const watchInserts = (list: HTMLElement | null) => {
  if (list === null) return;
  const onBeforeInput = (event: InputEvent) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !event.data) return;
    // A composition is told whole at each key: only what the last one changed is new.
    if (event.inputType === "insertCompositionText") return;
    const { value, selectionStart, selectionEnd } = input;
    coming.set(input, {
      before: value.slice(0, selectionStart ?? 0),
      text: event.data,
      after: value.slice(selectionEnd ?? value.length),
    });
  };
  list.addEventListener("beforeinput", onBeforeInput, true);
  return () => list.removeEventListener("beforeinput", onBeforeInput, true);
};

const unspaced = (text: string) => text.replace(/\s+/gu, "");

/**
 * What was just put into `input`, which held `old`. Not every change is announced, so what was noted
 * counts only when it explains the new text.
 */
export const insertedText = (input: HTMLInputElement, old: string): Pasted => {
  const noted = coming.get(input);
  coming.delete(input);
  const explains =
    noted !== undefined &&
    unspaced(noted.before + noted.text + noted.after) === unspaced(input.value);
  return explains ? noted : insertedIn(old, input.value);
};
