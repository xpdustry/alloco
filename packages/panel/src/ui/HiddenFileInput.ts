import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

/** Forgets the choice, so that choosing the same file again counts as a change. */
const ForgetsChoice = Mount.makeStream("ForgetsChoice", {}, (input: HTMLInputElement) =>
  Stream.fromEventListener(input, "change").pipe(
    Stream.runForEach(() =>
      Effect.sync(() => {
        input.value = "";
      }),
    ),
    Stream.fromEffectDrain,
  ),
);

export type FileInputRef = ReturnType<typeof fileInputRef>;

export const fileInputRef = (name: string) => Html.ref(name, "input");

/** A file input for a button of the page's own to open with `openFileInput`. */
export const HiddenFileInput = <M>(
  h: Html.H<M>,
  options: {
    readonly of: FileInputRef;
    readonly label: string;
    readonly accept?: string;
    readonly multiple?: boolean;
    readonly onPick: (files: ReadonlyArray<File>) => M | undefined;
  },
) =>
  h.input
    .key("file-input")
    .attrs({
      type: "file",
      hidden: "",
      "aria-label": options.label,
      accept: options.accept,
      multiple: options.multiple === true ? "" : undefined,
    })
    .ref(options.of)
    .onMount(ForgetsChoice())
    .on("change", ({ files }) => (files.length === 0 ? undefined : options.onPick(files)));

export const openFileInput = <M>(of: FileInputRef, settled: M) =>
  HtmlCommand.showPicker(of, () => settled);
