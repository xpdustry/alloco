/**
 * A file too large to edit in the browser, read-only: paged from disk as the reader scrolls, and
 * searched whole on the node.
 */
import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, CaseSensitive, ChevronsDown, ChevronsUp } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  ANY_VERSION,
  fileSearchQuery,
  landingUnknown,
  readFileRange,
  useUpload,
} from "../api/files.ts";
import { problemText } from "../api/problem.ts";
import { useShell } from "../navigation/shell.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { CodeArea } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { downloadAs, nameOf } from "./download.ts";
import { FileMenu, type CodeView, type Pin } from "./FileMenu.tsx";
import { FileHeader } from "./FilePath.tsx";
import { LargeFile, type WindowState } from "./largeFile.ts";
import { DownloadState } from "./MediaPreview.tsx";

type Match = Schemas["FileSearchMatch"];

/** A log is read from its newest lines; anything else from its first. */
const openingOf = (path: string) => (/\.log$/iu.test(path) ? "end" : "start");

const SEARCH_LIMIT = 500;

/** `1.2–1.5 MiB`, or `512 KiB–1.5 MiB` across units. */
const spanOf = (start: number, end: number) => {
  const [from = "", fromUnit] = Bytes.format(start).split(" ");
  const to = Bytes.format(end);
  return fromUnit === to.split(" ")[1] ? `${from}–${to}` : `${Bytes.format(start)}–${to}`;
};

/** `1.2–1.5 MiB`, ` of 40 MiB`, and the line at the top of the view when known. */
const positionOf = (state: Pick<WindowState, "start" | "end" | "size" | "topLine">) => ({
  range: spanOf(state.start, state.end),
  of: ` of ${Bytes.format(state.size)}`,
  line: state.topLine === null ? null : `Line ${state.topLine.toLocaleString("en")}`,
});

function ReadOnlyBadge({ limit }: { readonly limit: number }) {
  return (
    <Tooltip content={`Files over ${Bytes.format(limit)} are view-only in the browser`}>
      <Badge tone="neutral" className="gap-1 @max-md:px-1">
        <Icon name="lock" className="size-3" />
        <span className="@max-md:sr-only">Read-only</span>
      </Badge>
    </Tooltip>
  );
}

/** Says why there is no Save, and what to do instead. */
function ViewOnlyNotice({
  limit,
  canWrite,
  onDownload,
  onReplace,
}: {
  readonly limit: number;
  readonly canWrite: boolean;
  readonly onDownload: () => void;
  readonly onReplace: () => void;
}) {
  return (
    <div
      role="note"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <Icon name="info" className="size-3.5" />
      <span className="min-w-0 flex-1">
        <span className="@max-md:hidden">
          Files over {Bytes.format(limit)} are view-only in the browser. Download it to edit it
          locally, or replace it with an upload.
        </span>
        <span className="@md:hidden">View-only over {Bytes.format(limit)}.</span>
      </span>
      {/* A phone has both in the file's menu, and Download at its foot. */}
      <span className="flex gap-1 phone:hidden">
        <Button size="xs" variant="ghost" onClick={onDownload}>
          Download
        </Button>
        {canWrite ? (
          <Button size="xs" variant="ghost" onClick={onReplace}>
            Replace…
          </Button>
        ) : null}
      </span>
    </div>
  );
}

/** Characters kept before a match where the line does not fit: the match stays in sight. */
const NARROW_BEFORE = 16;

/** A match in its line, the match marked; on a narrow screen, only the end before it. */
function Excerpt({ match }: { readonly match: Match }) {
  const before = match.text.slice(0, match.from);
  const cut = before.length > NARROW_BEFORE;
  return (
    <span className="min-w-0 flex-1 truncate font-mono">
      <span className={cut ? "@max-md:hidden" : undefined}>
        {match.clippedBefore ? "…" : null}
        {before}
      </span>
      {cut ? <span className="@md:hidden">…{before.slice(-NARROW_BEFORE)}</span> : null}
      <mark className="rounded-sm bg-warning/30 text-foreground">
        {match.text.slice(match.from, match.to)}
      </mark>
      {match.text.slice(match.to)}
      {match.clippedAfter ? "…" : null}
    </span>
  );
}

interface Searched {
  readonly query: string;
  readonly caseSensitive: boolean;
}

const countOf = (found: Schemas["FileSearch"] | undefined) => {
  if (found === undefined) return "Searching…";
  const count = found.matches.length;
  if (count === 0) return "No matches";
  return `${count.toLocaleString("en")}${found.truncated ? "+" : ""} ${count === 1 ? "match" : "matches"}`;
};

function SearchBar({
  unit,
  path,
  onJump,
  onEdge,
}: {
  readonly unit: string;
  readonly path: string;
  /** `size`: the file's size when the search found `match`. */
  readonly onJump: (match: Match, size: number) => void;
  readonly onEdge: (side: "start" | "end") => void;
}) {
  const [text, setText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searched, setSearched] = useState<Searched | null>(null);
  const [current, setCurrent] = useState<number | null>(null);
  const [listed, setListed] = useState(true);
  const search = useQuery({
    ...fileSearchQuery(
      unit,
      path,
      searched?.query ?? "",
      searched?.caseSensitive ?? false,
      SEARCH_LIMIT,
    ),
    enabled: searched !== null,
  });
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- nothing to step through until a search answers; the status beside it says it is searching or failed.
  const matches = search.data?.matches ?? [];
  const submit = () => {
    if (text === "") return;
    const next = { query: text, caseSensitive };
    if (searched?.query === next.query && searched.caseSensitive === next.caseSensitive) {
      void search.refetch();
    } else {
      setSearched(next);
    }
    setCurrent(null);
    setListed(true);
  };
  const mobile = useShell() === "phone";
  const jump = (index: number) => {
    const match = matches[index];
    if (match === undefined || search.data === undefined) return;
    setCurrent(index);
    // A phone has no room for the list and the line both: the arrows step on from here.
    if (mobile) setListed(false);
    onJump(match, search.data.size);
  };
  const step = (by: 1 | -1) => {
    if (matches.length === 0) return;
    jump(
      current === null
        ? by === 1
          ? 0
          : matches.length - 1
        : (current + by + matches.length) % matches.length,
    );
  };
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    // Enter searches a new text, then steps through what it found.
    const unchanged =
      searched?.query === text && searched.caseSensitive === caseSensitive && search.isSuccess;
    if (unchanged && matches.length > 0) step(event.shiftKey ? -1 : 1);
    else submit();
  };
  return (
    <Disclosure.Root
      open={listed && matches.length > 0}
      onOpenChange={setListed}
      className="flex shrink-0 flex-col border-b"
    >
      <div
        role="search"
        aria-label="Search the whole file"
        className="flex flex-wrap items-center gap-1 p-1.5"
      >
        <form
          className={cn(
            "relative flex min-w-0 flex-1 items-center",
            // Until there is a count to step through, the edges fit beside it on any phone.
            searched === null ? "basis-40" : "basis-56",
          )}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Icon
            name="search"
            className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Search the whole file"
            placeholder="Search whole file"
            spellCheck={false}
            autoComplete="off"
            maxLength={1024}
            className="h-8 pr-9 pl-7 font-mono text-base placeholder:font-sans pointer-coarse:pr-11 desk:text-xs [&::-webkit-search-cancel-button]:hidden"
            value={text}
            onChange={(event) => setText(event.target.value.replaceAll(/[\r\n]/gu, ""))}
            onKeyDown={keyDown}
          />
          <Tooltip content="Match case" className="absolute right-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Match case"
              aria-pressed={caseSensitive}
              className="text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
              onClick={() => setCaseSensitive((on) => !on)}
            >
              <CaseSensitive aria-hidden className="size-4" />
            </Button>
          </Tooltip>
        </form>
        {searched === null ? null : (
          <div className="flex items-center gap-0.5">
            <span
              role="status"
              className="px-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
            >
              {search.isError
                ? "Search failed"
                : current === null
                  ? countOf(search.data)
                  : `${(current + 1).toLocaleString("en")} / ${countOf(search.data)}`}
            </span>
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label="Previous match"
              disabled={matches.length === 0}
              onClick={() => step(-1)}
            >
              <ArrowUp aria-hidden className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label="Next match"
              disabled={matches.length === 0}
              onClick={() => step(1)}
            >
              <ArrowDown aria-hidden className="size-4" />
            </Button>
            <Disclosure.Trigger
              disabled={matches.length === 0}
              render={
                <Button
                  variant="ghost"
                  size="toolbar-icon"
                  aria-label={listed ? "Hide matches" : "Show matches"}
                />
              }
            >
              <Icon name="menu" />
            </Disclosure.Trigger>
          </div>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip content="Go to start">
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label="Go to start"
              onClick={() => onEdge("start")}
            >
              <ChevronsUp aria-hidden className="size-4" />
            </Button>
          </Tooltip>
          <Tooltip content="Go to end">
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label="Go to end"
              onClick={() => onEdge("end")}
            >
              <ChevronsDown aria-hidden className="size-4" />
            </Button>
          </Tooltip>
        </div>
      </div>
      {search.isError ? (
        <ProblemBanner
          error={search.error}
          onRetry={() => void search.refetch()}
          className="m-1.5 mt-0"
        />
      ) : null}
      <Disclosure.Panel>
        <ol
          aria-label="Matches"
          className="max-h-48 overflow-y-auto border-t py-1 text-xs desk:max-h-56"
        >
          {matches.map((match, index) => (
            <li key={match.offset}>
              <button
                type="button"
                aria-current={index === current ? "true" : undefined}
                className="flex w-full items-baseline gap-3 px-3 py-1 text-left focus-ring hover:bg-muted aria-current:bg-accent"
                onClick={() => jump(index)}
              >
                <span className="w-16 shrink-0 text-right text-muted-foreground tabular-nums">
                  {match.line.toLocaleString("en")}
                </span>
                <Excerpt match={match} />
              </button>
            </li>
          ))}
        </ol>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

const STEP = 0.01;
const PAGE_STEP = 0.1;

/** Where the view is in the file, and what the window holds of it: click to go anywhere. */
function PositionBar({
  state,
  onGo,
  onEdge,
  children,
}: {
  readonly state: WindowState;
  readonly onGo: (offset: number) => void;
  readonly onEdge: (side: "start" | "end") => void;
  readonly children: ReactNode;
}) {
  const { size, start, end, top } = state;
  const share = (bytes: number) => (size === 0 ? 0 : Math.min(100, (bytes / size) * 100));
  const position = positionOf(state);
  const go = (fraction: number) => onGo(Math.round(Math.max(0, Math.min(1, fraction)) * size));
  const pointer = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    go((event.clientX - box.left) / box.width);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = size === 0 ? 0 : top / size;
    const moves: Readonly<Record<string, () => void>> = {
      Home: () => onEdge("start"),
      End: () => onEdge("end"),
      PageUp: () => go(at - PAGE_STEP),
      PageDown: () => go(at + PAGE_STEP),
      ArrowLeft: () => go(at - STEP),
      ArrowDown: () => go(at - STEP),
      ArrowRight: () => go(at + STEP),
      ArrowUp: () => go(at + STEP),
    };
    const move = moves[event.key];
    if (move === undefined) return;
    event.preventDefault();
    move();
  };
  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1.5 phone:pb-safe-2">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Position in file"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share(top))}
        aria-valuetext={`${Bytes.format(top)} of ${Bytes.format(size)}`}
        className="group relative h-5 min-w-24 flex-1 basis-32 cursor-pointer rounded-sm focus-ring"
        onPointerDown={pointer}
        onKeyDown={key}
      >
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted group-hover:bg-muted-foreground/20">
          <div
            data-testid="loaded-range"
            className="absolute inset-y-0 rounded-full bg-primary/30"
            style={{
              left: `${share(start)}%`,
              width: `${Math.max(0.5, share(end) - share(start))}%`,
            }}
          />
        </div>
        <div
          aria-hidden
          className="absolute top-1/2 h-3.5 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
          style={{ left: `${share(top)}%` }}
        />
      </div>
      <span className="flex gap-x-3 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        <span>
          {position.range}
          <span className="@max-md:hidden">{position.of}</span>
        </span>
        {position.line === null ? null : <span>{position.line}</span>}
      </span>
      {children}
    </div>
  );
}

/** Asks before an upload from this computer replaces the file, as it is on disk now. */
function ReplaceUpload({
  unit,
  path,
  size,
  file,
  onClose,
  onReplaced,
}: {
  readonly unit: string;
  readonly path: string;
  readonly size: number;
  readonly file: File;
  readonly onClose: () => void;
  /** `size`: the upload's, or `null` when it is not known whether it landed. */
  readonly onReplaced: (size: number | null) => void;
}) {
  const upload = useUpload(unit);
  const [progress, setProgress] = useState<string | null>(null);
  const replace = () => {
    setProgress("Starting");
    upload
      .mutateAsync({
        path,
        file,
        base: ANY_VERSION,
        onProgress: (sent) => setProgress(`${Bytes.format(sent)} of ${Bytes.format(file.size)}`),
        onLanding: () => setProgress("Finishing"),
      })
      .then(
        () => onReplaced(file.size),
        (error: unknown) => {
          setProgress(null);
          if (landingUnknown(error)) {
            // It may have landed all the same: read the file as it is now.
            toast(
              "danger",
              `Could not confirm ${nameOf(path)} was replaced`,
              "The node accepted the upload, then its progress could not be read. The file is shown as it is now.",
            );
            onReplaced(null);
          } else {
            toast("danger", `Could not replace ${nameOf(path)}`, problemText(error));
          }
        },
      );
  };
  return (
    <ConfirmDialog
      title={`Replace ${nameOf(path)}?`}
      confirmLabel={progress === null ? "Replace" : progress}
      pending={progress !== null}
      onClose={onClose}
      onConfirm={replace}
    >
      <p>
        <span className="font-mono text-xs wrap-anywhere text-foreground">{path}</span> (
        {Bytes.format(size)}) is replaced with{" "}
        <span className="font-mono text-xs wrap-anywhere text-foreground">{file.name}</span> (
        {Bytes.format(file.size)}) from your computer, whatever it holds by then.
      </p>
    </ConfirmDialog>
  );
}

const useLargeFile = (unit: string, path: string, size: number) => {
  const [file] = useState(
    () =>
      new LargeFile(
        (span, signal) => readFileRange(unit, path, span, signal),
        size,
        openingOf(path),
      ),
  );
  const state = useSyncExternalStore(file.subscribe, file.getSnapshot);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tells text from binary once per file opened; the window pages itself from then.
  useEffect(() => {
    void file.sniff();
    return file.dispose;
  }, [file]);
  return { file, state };
};

function LargeFileTextBody({
  unit,
  path,
  limit,
  code,
  file,
  state,
  canWrite,
  searchKey,
  onDownload,
  onReplace,
}: {
  readonly unit: string;
  readonly path: string;
  readonly limit: number;
  readonly code: CodeView;
  readonly file: LargeFile;
  readonly state: WindowState;
  readonly canWrite: boolean;
  readonly searchKey: number;
  readonly onDownload: () => void;
  readonly onReplace: () => void;
}) {
  return (
    <>
      <ViewOnlyNotice
        limit={limit}
        canWrite={canWrite}
        onDownload={onDownload}
        onReplace={onReplace}
      />
      <SearchBar
        key={searchKey}
        unit={unit}
        path={path}
        onJump={(match, found) =>
          void file.open(match.offset, {
            line: match.line,
            length: match.to - match.from,
            size: found,
          })
        }
        onEdge={file.edge}
      />
      {state.error === null ? null : (
        <ProblemBanner
          error={state.error}
          className="m-2"
          onRetry={() => void (state.phase === "sniffing" ? file.sniff() : file.open(state.top))}
        />
      )}
      {state.phase === "text" ? (
        <CodeArea
          key={path}
          label={`Contents of ${path}, read-only`}
          filename={path}
          wrap={code.wrap}
          flush
          ref={code.ref}
          className="file-text h-auto flex-1 resize-none file-text-read"
          text=""
          readOnly
          onChange={() => undefined}
          onWindow={file.attach}
        />
      ) : (
        <div aria-busy className="flex-1" />
      )}
      <PositionBar state={state} onGo={(offset) => void file.open(offset)} onEdge={file.edge}>
        <Button size="toolbar" className="ml-auto @max-md:w-8 @max-md:px-0" onClick={onDownload}>
          <Icon name="download" />
          <span className="@max-md:sr-only">Download</span>
        </Button>
      </PositionBar>
    </>
  );
}

export function LargeFileViewer({
  unit,
  path,
  size,
  limit,
  code,
  pin,
  entries,
  back,
  onClose,
  onSize,
}: {
  readonly unit: string;
  readonly path: string;
  /** The file's size as last seen: the window reports a newer one as it reads. */
  readonly size: number;
  /** The largest file the editor opens. */
  readonly limit: number;
  readonly code: CodeView;
  readonly pin?: Pin | null | undefined;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly back?: ReactNode;
  readonly onClose: () => void;
  readonly onSize: (size: number) => void;
}) {
  const { file, state } = useLargeFile(unit, path, size);
  const canWrite = useCapability({ action: "files.write", targets: { unit } });
  const picker = useRef<HTMLInputElement>(null);
  const mobile = useShell() === "phone";
  const [replacing, setReplacing] = useState<File | null>(null);
  const [searchKey, setSearchKey] = useState(0);
  const reported = useEffectEvent((bytes: number) => {
    if (bytes !== size) onSize(bytes);
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- the size each range read reports is newer than the listing's: the header shows it, and a file now small enough opens in the editor.
  useEffect(() => {
    if (state.phase !== "sniffing") reported(state.size);
  }, [state.phase, state.size]);
  const download = () => downloadAs(unit, path, nameOf(path));
  const replace = () => picker.current?.click();
  const menu: ReadonlyArray<MenuEntry> = [
    { key: "download", label: "Download", icon: "download", group: "file", onSelect: download },
    {
      key: "replace",
      label: "Replace with upload…",
      icon: "upload",
      group: "file",
      disabled: !canWrite.allowed,
      reason: canWrite.reason,
      onSelect: replace,
    },
    ...entries,
  ];
  return (
    <section aria-label={path} className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <FileHeader path={path} readOnly back={back} onClose={onClose}>
        {mobile ? null : (
          <span className="mr-2 flex items-center gap-2 text-xs text-muted-foreground">
            <DataSize bytes={state.size} className="hidden @sm:inline" />
            <ReadOnlyBadge limit={limit} />
          </span>
        )}
        <FileMenu
          pin={pin}
          text={state.phase === "text" ? code : null}
          find="Find in loaded text"
          // The whole file is searched from the bar below.
          first={null}
          entries={menu}
        />
      </FileHeader>
      <input
        ref={picker}
        type="file"
        hidden
        aria-label={`Replace ${nameOf(path)} with a file`}
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = "";
          if (picked !== undefined) setReplacing(picked);
        }}
      />
      {state.phase === "binary" ? (
        <DownloadState
          unit={unit}
          path={path}
          title="Cannot show in browser"
          reason="This file contains binary data."
        />
      ) : (
        <LargeFileTextBody
          unit={unit}
          path={path}
          limit={limit}
          code={code}
          file={file}
          state={state}
          canWrite={canWrite.allowed}
          searchKey={searchKey}
          onDownload={download}
          onReplace={replace}
        />
      )}
      {replacing === null ? null : (
        <ReplaceUpload
          unit={unit}
          path={path}
          size={state.size}
          file={replacing}
          onClose={() => setReplacing(null)}
          onReplaced={(bytes) => {
            setReplacing(null);
            setSearchKey((generation) => generation + 1);
            // Text or binary is told anew: the upload may be either. Its size is reported once read.
            void file.reload(bytes ?? state.size);
          }}
        />
      )}
    </section>
  );
}
