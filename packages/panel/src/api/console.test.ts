import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { afterCleared } from "../console/ConsoleTab.tsx";
import { ADA, PHINNER } from "../test/fixtures.ts";
import type { Schemas } from "./client.ts";
import {
  ConsoleConnection,
  forgetConsoles,
  HISTORY_LINES,
  OLDER_PAGE,
  holdConsole,
  leaseConsole,
  merge,
  rowsOf,
  type ConsoleSocket,
  type ReadBefore,
  type ReadOutput,
} from "./console.ts";
import { READ_ONLY, showAs } from "./viewing.ts";

type Frame = Schemas["ConsoleServerFrame"];

class FakeSocket implements ConsoleSocket {
  readyState = 0;
  readonly after: number | null;
  readonly sent: Array<string> = [];
  readonly #opened: Array<() => void> = [];
  readonly #messages: Array<(event: MessageEvent<unknown>) => void> = [];
  readonly #closed: Array<(event: CloseEvent) => void> = [];

  constructor(after: number | null) {
    this.after = after;
  }

  addEventListener(
    ...[type, listener]:
      | [type: "open", listener: () => void]
      | [type: "message", listener: (event: MessageEvent<unknown>) => void]
      | [type: "close", listener: (event: CloseEvent) => void]
  ) {
    if (type === "open") this.#opened.push(listener);
    else if (type === "message") this.#messages.push(listener);
    else this.#closed.push(listener);
  }

  open() {
    this.readyState = 1;
    for (const listener of this.#opened) listener();
  }

  frame(frame: Frame) {
    this.text(JSON.stringify(frame));
  }

  text(data: string) {
    const event = new MessageEvent("message", { data });
    for (const listener of this.#messages) listener(event);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const event = new CloseEvent("close", { code, reason });
    for (const listener of this.#closed) listener(event);
  }
}

const line = (seq: number) =>
  ({
    type: "line",
    seq,
    at: "2026-11-23T12:00:00.000Z",
    stream: "stdout",
    text: `line ${seq}`,
  }) as const satisfies Frame;

const unread: ReadOutput = () => Promise.resolve(undefined);

const connect = (unit: string, readOutput: ReadOutput = unread) => {
  const sockets: Array<FakeSocket> = [];
  const connection = new ConsoleConnection(
    unit,
    (_unit, after) => {
      const socket = new FakeSocket(after);
      sockets.push(socket);
      return socket;
    },
    readOutput,
  );
  let renders = 0;
  connection.subscribe(() => {
    renders += 1;
  });
  const stop = connection.start();
  const socket = sockets[0];
  if (socket === undefined) throw new Error("no socket opened");
  socket.open();
  return { connection, socket, sockets, stop, renders: () => renders };
};

const ready = (latestSeq: number): Frame => ({ type: "ready", latestSeq });
const READY = ready(0);

const seqs = (connection: ConsoleConnection) =>
  connection.getSnapshot().lines.map((each) => each.seq);

afterEach(() => {
  forgetConsoles();
  vi.useRealTimers();
});

describe("a console's replay", () => {
  it("shows a whole replay in one update when the node says ready", () => {
    vi.useFakeTimers();
    const { connection, socket, stop, renders } = connect("unt_replay");
    const before = renders();
    for (let seq = 1; seq <= 300; seq += 1) socket.frame(line(seq));
    expect(seqs(connection)).toEqual([]);

    socket.frame(READY);
    expect(renders() - before).toBe(1);
    expect(seqs(connection)).toHaveLength(300);
    expect(connection.getSnapshot().status).toEqual({ kind: "live" });
    stop();
  });

  it("shows a slow replay as it goes rather than staying blank", () => {
    vi.useFakeTimers();
    const { connection, socket, stop } = connect("unt_slow");
    socket.frame(line(1));
    socket.frame(line(2));
    vi.advanceTimersByTime(250);
    expect(seqs(connection)).toEqual([1, 2]);

    socket.frame(line(3));
    socket.frame(READY);
    expect(seqs(connection)).toEqual([1, 2, 3]);
    stop();
  });

  it("drops a frame that is not JSON and keeps the stream", () => {
    vi.useFakeTimers();
    const { connection, socket, sockets, stop } = connect("unt_malformed");
    socket.frame(READY);
    expect(() => socket.text("{not json")).not.toThrow();
    socket.frame(line(1));
    vi.runOnlyPendingTimers();
    expect(seqs(connection)).toEqual([1]);
    expect(sockets).toHaveLength(1);
    stop();
  });

  it("coalesces a burst of live lines into one update", () => {
    vi.useFakeTimers();
    const { connection, socket, stop, renders } = connect("unt_burst");
    socket.frame(READY);
    const before = renders();
    for (let seq = 1; seq <= 50; seq += 1) socket.frame(line(seq));
    expect(renders()).toBe(before);

    vi.runOnlyPendingTimers();
    expect(renders() - before).toBe(1);
    expect(seqs(connection)).toHaveLength(50);
    stop();
  });
});

describe("a console shown again", () => {
  it("resumes after the lines it showed, and shows them once the node answers", () => {
    const first = connect("unt_back");
    first.socket.frame(line(1));
    first.socket.frame(line(2));
    first.socket.frame(READY);
    first.stop();

    const again = connect("unt_back");
    expect(again.socket.after).toBe(2);
    expect(seqs(again.connection)).toEqual([]);
    const before = again.renders();
    again.socket.frame(ready(2));
    expect(again.renders() - before).toBe(1);
    expect(seqs(again.connection)).toEqual([1, 2]);
    again.stop();
  });

  it("never shows remembered lines to a reader the node refuses", () => {
    const first = connect("unt_refused");
    first.socket.frame(line(1));
    first.socket.frame(READY);
    first.stop();

    const again = connect("unt_refused");
    again.socket.close(1008, "forbidden");
    expect(seqs(again.connection)).toEqual([]);
    expect(again.connection.getSnapshot().status).toEqual({ kind: "closed", reason: "forbidden" });
    again.stop();

    const third = connect("unt_refused");
    expect(third.socket.after).toBeNull();
    third.stop();
  });

  it("clears what it showed once the reader lost the console, and keeps nothing", () => {
    const first = connect("unt_lost");
    first.socket.frame(line(1));
    first.socket.frame(READY);
    expect(seqs(first.connection)).toEqual([1]);
    first.socket.close(1008, "forbidden");
    expect(first.connection.getSnapshot().status).toEqual({ kind: "closed", reason: "forbidden" });
    expect(seqs(first.connection)).toEqual([]);
    first.stop();

    const again = connect("unt_lost");
    again.socket.frame(READY);
    expect(seqs(again.connection)).toEqual([]);
    expect(again.socket.after).toBeNull();
    again.stop();
  });

  it("remembers nothing from a session that ended, even a console closed after signing out", () => {
    const first = connect("unt_signed_out");
    first.socket.frame(line(1));
    first.socket.frame(READY);
    forgetConsoles();
    first.stop();

    const again = connect("unt_signed_out");
    expect(again.socket.after).toBeNull();
    again.stop();
  });

  it("forgets every console once a session expires", () => {
    const other = connect("unt_other");
    other.socket.frame(line(1));
    other.socket.frame(READY);
    other.stop();

    const expiring = connect("unt_expiring");
    expiring.socket.frame(READY);
    expiring.socket.close(1008, "expired");
    expiring.stop();

    const again = connect("unt_other");
    expect(again.socket.after).toBeNull();
    again.stop();
  });

  it("starts over from the tail when the node's console restarted below the cursor", () => {
    const first = connect("unt_reset");
    for (let seq = 1; seq <= 5; seq += 1) first.socket.frame(line(seq));
    first.socket.frame(READY);
    first.stop();

    const again = connect("unt_reset");
    expect(again.socket.after).toBe(5);
    again.socket.frame(ready(2));
    expect(again.socket.readyState).toBe(3);
    const fresh = again.sockets[1];
    if (fresh === undefined) throw new Error("no fresh socket");
    expect(fresh.after).toBeNull();
    expect(seqs(again.connection)).toEqual([]);

    fresh.open();
    fresh.frame(line(1));
    fresh.frame(line(2));
    fresh.frame(ready(2));
    expect(seqs(again.connection)).toEqual([1, 2]);
    again.stop();
  });

  it("keeps only the consoles shown last", () => {
    for (let index = 0; index < 9; index += 1) {
      const shown = connect(`unt_${index}`);
      shown.socket.frame(line(1));
      shown.socket.frame(READY);
      shown.stop();
    }
    expect(connect("unt_0").socket.after).toBeNull();
    expect(connect("unt_8").socket.after).toBe(1);
  });
});

/** A console as a view gets it, with every socket it opens collected in `sockets`. */
const leased = (unit: string, sockets: Array<FakeSocket>) =>
  leaseConsole(
    unit,
    (each) =>
      new ConsoleConnection(
        each,
        (_unit, after) => {
          const socket = new FakeSocket(after);
          sockets.push(socket);
          return socket;
        },
        unread,
      ),
  );

const only = (sockets: ReadonlyArray<FakeSocket>, index = 0) => {
  const socket = sockets[index];
  if (socket === undefined) throw new Error(`no socket ${index}`);
  return socket;
};

/** A console shown, live with lines 1 and 2, then left. */
const shownThenLeft = (unit: string, sockets: Array<FakeSocket>) => {
  const connection = leased(unit, sockets);
  const release = holdConsole(connection);
  const socket = only(sockets, sockets.length - 1);
  socket.open();
  socket.frame(line(1));
  socket.frame(line(2));
  socket.frame(ready(2));
  release();
  return { connection, socket };
};

describe("a console left for a moment", () => {
  it("shows live at once when shown again in time, on the same socket", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const { connection, socket } = shownThenLeft("unt_warm", sockets);
    vi.advanceTimersByTime(20_000);

    const again = leased("unt_warm", sockets);
    expect(again).toBe(connection);
    expect(again.getSnapshot().status).toEqual({ kind: "live" });
    expect(seqs(again)).toEqual([1, 2]);
    const statuses: Array<string> = [];
    again.subscribe(() => statuses.push(again.getSnapshot().status.kind));
    const release = holdConsole(again);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toEqual([socket]);
    expect(socket.readyState).toBe(1);
    expect(statuses).not.toContain("connecting");
    release();
  });

  it("closes the socket once the grace passes, and resumes after its lines", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const { connection, socket } = shownThenLeft("unt_cooled", sockets);
    vi.advanceTimersByTime(25_000);
    expect(socket.readyState).toBe(3);

    const again = leased("unt_cooled", sockets);
    expect(again).not.toBe(connection);
    const release = holdConsole(again);
    expect(only(sockets, 1).after).toBe(2);
    expect(again.getSnapshot().status).toEqual({ kind: "connecting" });
    release();
  });

  it("closes every kept socket at once when the session ends, and keeps no line", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const first = shownThenLeft("unt_forget_a", sockets);
    const second = shownThenLeft("unt_forget_b", sockets);
    forgetConsoles();
    expect(first.socket.readyState).toBe(3);
    expect(second.socket.readyState).toBe(3);
    expect(seqs(first.connection)).toEqual([]);

    const again = leased("unt_forget_a", sockets);
    expect(again).not.toBe(first.connection);
    const release = holdConsole(again);
    expect(only(sockets, 2).after).toBeNull();
    release();
  });

  it("closes a console still shown when the session ends, and its old socket says nothing more", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const connection = leased("unt_forget_shown", sockets);
    const release = holdConsole(connection);
    const socket = only(sockets);
    socket.open();
    socket.frame(line(1));
    socket.frame(ready(1));
    expect(seqs(connection)).toEqual([1]);
    const notified: Array<string> = [];
    connection.subscribe(() => notified.push(connection.getSnapshot().status.kind));

    forgetConsoles();
    expect(socket.readyState).toBe(3);
    expect(connection.getSnapshot()).toMatchObject({
      lines: [],
      status: { kind: "closed", reason: "expired" },
    });
    expect(notified).toContain("closed");

    socket.frame(line(2));
    socket.frame(ready(2));
    vi.advanceTimersByTime(60_000);
    expect(seqs(connection)).toEqual([]);
    expect(connection.getSnapshot().status).toEqual({ kind: "closed", reason: "expired" });
    expect(sockets).toEqual([socket]);
    release();
    expect(sockets).toEqual([socket]);
  });

  it("keeps only the sockets of the consoles left last", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const left = ["a", "b", "c", "d", "e"].map((name) => shownThenLeft(`unt_few_${name}`, sockets));
    expect(left.map(({ socket }) => socket.readyState)).toEqual([3, 1, 1, 1, 1]);
  });

  it("lets go of a console the node shut while no one showed it", () => {
    vi.useFakeTimers();
    const sockets: Array<FakeSocket> = [];
    const { connection, socket } = shownThenLeft("unt_revoked", sockets);
    socket.close(1008, "forbidden");
    const again = leased("unt_revoked", sockets);
    expect(again).not.toBe(connection);
    const release = holdConsole(again);
    expect(only(sockets, 1).after).toBeNull();
    release();
  });
});

describe("a gap in a console", () => {
  it("keeps lines in order whatever order they arrive in", () => {
    const lines = (...seq: Array<number>) => seq.map(line);
    expect(merge(lines(1), lines(3, 2)).map((each) => each.seq)).toEqual([1, 2, 3]);
    expect(merge(lines(1, 2), lines(3, 4)).map((each) => each.seq)).toEqual([1, 2, 3, 4]);
    expect(merge(lines(1, 3), lines(2, 3)).map((each) => each.seq)).toEqual([1, 2, 3]);
  });

  it("fills a gap read back while live lines keep coming", async () => {
    vi.useFakeTimers();
    const { connection, socket, stop } = connect("unt_fill", (_unit, after) =>
      Promise.resolve({
        lines: [line(after + 1)],
        oldestSeq: after + 1,
        latestSeq: 3,
        truncated: false,
      }),
    );
    socket.frame(READY);
    socket.frame(line(1));
    socket.frame({ type: "gap", from: 2, to: 2 });
    socket.frame(line(3));
    await vi.runAllTimersAsync();
    expect(seqs(connection)).toEqual([1, 2, 3]);
    stop();

    const again = connect("unt_fill");
    expect(again.socket.after).toBe(3);
    again.stop();
  });

  it("resumes before a gap still being read back when the console is left", () => {
    vi.useFakeTimers();
    const first = connect("unt_gap", () => new Promise(() => undefined));
    first.socket.frame(READY);
    first.socket.frame(line(1));
    first.socket.frame({ type: "gap", from: 2, to: 2 });
    first.socket.frame(line(3));
    vi.runOnlyPendingTimers();
    expect(seqs(first.connection)).toEqual([1, 3]);
    first.stop();

    const again = connect("unt_gap");
    expect(again.socket.after).toBe(1);
    again.socket.frame(line(2));
    again.socket.frame(line(3));
    again.socket.frame(ready(3));
    expect(seqs(again.connection)).toEqual([1, 2, 3]);
    again.stop();
  });
});

describe("lines a console could not show", () => {
  const holes = (connection: ConsoleConnection) =>
    connection.getSnapshot().holes.map(({ from, to, state }) => `${from}-${to} ${state}`);

  it("retries a failed gap read with backoff, marking the hole until it is filled", async () => {
    vi.useFakeTimers();
    const readOutput = vi
      .fn<ReadOutput>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ lines: [line(2)], oldestSeq: 2, latestSeq: 3, truncated: false });
    const { connection, socket, stop } = connect("unt_gap_retry", readOutput);
    socket.frame(READY);
    socket.frame(line(1));
    socket.frame({ type: "gap", from: 2, to: 2 });
    socket.frame(line(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(seqs(connection)).toEqual([1, 3]);
    expect(holes(connection)).toEqual(["2-2 retrying"]);
    // Still live, the second read fails a second later; the third, two seconds after that, lands.
    await vi.advanceTimersByTimeAsync(1000);
    expect(readOutput).toHaveBeenCalledTimes(2);
    expect(holes(connection)).toEqual(["2-2 retrying"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(readOutput).toHaveBeenCalledTimes(3);
    expect(connection.getSnapshot().status.kind).toBe("live");
    expect(seqs(connection)).toEqual([1, 2, 3]);
    expect(holes(connection)).toEqual([]);
    stop();
  });

  it("stops retrying a gap the next socket replays, and keeps nothing waiting", async () => {
    vi.useFakeTimers();
    const readOutput = vi.fn<ReadOutput>().mockResolvedValue(undefined);
    const { connection, socket, sockets, stop } = connect("unt_gap_replayed", readOutput);
    socket.frame(READY);
    socket.frame(line(1));
    socket.frame({ type: "gap", from: 2, to: 2 });
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1006);
    await vi.advanceTimersByTimeAsync(500);
    const next = sockets[1];
    if (next === undefined) throw new Error("no second socket");
    expect(next.after).toBe(1);
    expect(holes(connection)).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readOutput).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("marks lines the node pruned before they were read, where they were", async () => {
    vi.useFakeTimers();
    const { connection, socket, stop } = connect("unt_pruned", () =>
      Promise.resolve({ lines: [line(8)], oldestSeq: 8, latestSeq: 9, truncated: true }),
    );
    socket.frame(READY);
    socket.frame(line(1));
    socket.frame({ type: "gap", from: 2, to: 8 });
    socket.frame(line(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(seqs(connection)).toEqual([1, 8, 9]);
    expect(holes(connection)).toEqual(["2-7 pruned"]);
    const snapshot = connection.getSnapshot();
    expect(
      rowsOf(snapshot.lines, snapshot.holes).map((row) =>
        row.kind === "line" ? row.line.seq : `hole ${row.hole.from}`,
      ),
    ).toEqual([1, "hole 2", 8, 9]);
    stop();
  });

  it("numbers a restarted stream anew, so a view cleared before it hides none of its lines", () => {
    const first = connect("unt_clear_epoch");
    for (let seq = 1; seq <= 100; seq += 1) first.socket.frame(line(seq));
    first.socket.frame(ready(100));
    const before = first.connection.getSnapshot();
    const cleared = { stream: before.stream, seq: 100 };
    expect(afterCleared(before.lines, (each) => each.seq, before.stream, cleared)).toEqual([]);
    first.socket.close(1006);
    vi.useFakeTimers();
    first.stop();

    const again = connect("unt_clear_epoch");
    expect(again.socket.after).toBe(100);
    again.socket.frame(ready(3));
    const fresh = again.sockets[1];
    if (fresh === undefined) throw new Error("no fresh socket");
    fresh.open();
    for (let seq = 1; seq <= 3; seq += 1) fresh.frame(line(seq));
    fresh.frame(ready(3));
    const after = again.connection.getSnapshot();
    expect(after.stream).toBe(before.stream + 1);
    expect(
      afterCleared(after.lines, (each) => each.seq, after.stream, cleared).map((each) => each.seq),
    ).toEqual([1, 2, 3]);
    again.stop();
  });

  it("keeps a chatty stream's scrollback bounded in lines, text and holes", () => {
    vi.useFakeTimers();
    const { connection, socket, stop } = connect("unt_chatty");
    socket.frame(READY);
    const long = "x".repeat(8192);
    for (let seq = 1; seq <= 20_000; seq += 1) {
      socket.frame({ ...line(seq * 2), text: seq % 2 === 0 ? long : `short ${seq}` });
      // Every other line, the node skips one for this slow reader and says so.
      socket.frame({ type: "gap", from: seq * 2 + 1, to: seq * 2 + 1 });
      if (seq % 500 === 0) vi.runOnlyPendingTimers();
    }
    vi.runOnlyPendingTimers();
    const snapshot = connection.getSnapshot();
    expect(snapshot.lines.length).toBeLessThanOrEqual(2000);
    const text = snapshot.lines.reduce((sum, each) => sum + each.text.length, 0);
    expect(text).toBeLessThanOrEqual(2 * 1024 * 1024);
    // The newest lines are the ones kept.
    expect(snapshot.lines.at(-1)?.seq).toBe(40_000);
    expect(snapshot.holes.length).toBeLessThanOrEqual(64);
    expect(snapshot.holes.filter((hole) => hole.state !== "skipped").length).toBeLessThanOrEqual(
      16,
    );
    expect(vi.getTimerCount()).toBeLessThanOrEqual(17);
    stop();
  });
});

describe("gap reads a chatty console leaves behind", () => {
  it("keeps no more than its gap limit out at once: a gap it gives up has its read cancelled", () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal> = [];
    const readOutput = vi.fn<ReadOutput>((_unit, _after, _limit, signal) => {
      signals.push(signal);
      return new Promise(() => undefined);
    });
    const { connection, socket, stop } = connect("unt_pending_gap_reads", readOutput);
    try {
      socket.frame(READY);
      for (let seq = 1; seq <= 250; seq += 1) {
        socket.frame({ type: "gap", from: seq * 2 - 1, to: seq * 2 - 1 });
        socket.frame(line(seq * 2));
      }
      vi.runOnlyPendingTimers();
      const loading = connection.getSnapshot().holes.filter((hole) => hole.state === "loading");
      expect(loading).toHaveLength(16);
      expect(signals.filter((signal) => !signal.aborted)).toHaveLength(16);
    } finally {
      stop();
    }
    // Stopped, nothing is left out.
    expect(signals.filter((signal) => !signal.aborted)).toHaveLength(0);
  });
});

describe("a console open in a tab that shows a view", () => {
  it("sends nothing, though the session may be its own person's again, and says why", () => {
    const { connection, socket, stop } = connect("unt_viewing");
    socket.frame(READY);
    showAs({
      ...ADA,
      viewing: { by: PHINNER.person, until: "2026-12-17T14:32:00.000Z" },
    });
    try {
      expect(connection.send("stop")).toBe(false);
      expect(socket.sent).toEqual([]);
      expect(connection.getSnapshot().notice).toBe(READ_ONLY);
    } finally {
      showAs(null);
      stop();
    }
  });
});

describe("reading a console further back", () => {
  const stored = (seq: number): Schemas["ConsoleLine"] => {
    const { type: _type, ...rest } = line(seq);
    return rest;
  };
  /** A node holding lines 1 to `newest`, answering `before` reads as the server does. */
  const holding =
    (newest: number): ReadBefore =>
    (_unit, before, limit) => {
      const last = Math.min(before - 1, newest);
      const first = Math.max(1, last - limit + 1);
      const lines = Array.from({ length: Math.max(0, last - first + 1) }, (_, at) =>
        stored(first + at),
      );
      return Promise.resolve({
        lines,
        oldestSeq: lines[0]?.seq ?? null,
        latestSeq: newest,
        truncated: false,
      });
    };

  const connectBefore = (unit: string, readOlder: ReadBefore) => {
    const sockets: Array<FakeSocket> = [];
    const connection = new ConsoleConnection(
      unit,
      (_unit, after) => {
        const socket = new FakeSocket(after);
        sockets.push(socket);
        return socket;
      },
      unread,
      readOlder,
    );
    const stop = connection.start();
    const socket = sockets[0];
    if (socket === undefined) throw new Error("no socket opened");
    socket.open();
    return { connection, socket, stop };
  };

  it("loads a page before the oldest line, then says when it reached the start", async () => {
    const readOlder = vi.fn(holding(2500));
    const { connection, socket, stop } = connectBefore("unt_back", readOlder);
    for (let seq = 2301; seq <= 2500; seq += 1) socket.frame(line(seq));
    socket.frame(ready(2500));
    expect(connection.getSnapshot().older).toBe("more");

    connection.loadOlder();
    connection.loadOlder();
    expect(connection.getSnapshot().older).toBe("loading");
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("more"));
    expect(readOlder).toHaveBeenCalledOnce();
    expect(readOlder).toHaveBeenLastCalledWith("unt_back", 2301, OLDER_PAGE, expect.anything());
    expect(seqs(connection)).toHaveLength(200 + OLDER_PAGE);
    expect(seqs(connection)[0]).toBe(1301);

    // Past MAX_LINES, live lines no longer push the history out while it is read.
    socket.frame(line(2501));
    await vi.waitFor(() => expect(seqs(connection).at(-1)).toBe(2501));
    expect(seqs(connection)[0]).toBe(1301);

    connection.loadOlder();
    await vi.waitFor(() => expect(seqs(connection)[0]).toBe(301));
    expect(connection.getSnapshot().older).toBe("more");
    // A short page is the oldest the node keeps.
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("start"));
    expect(seqs(connection)[0]).toBe(1);
    connection.loadOlder();
    expect(readOlder).toHaveBeenCalledTimes(3);

    // Following the newest line again lets the history go.
    connection.keepTail();
    expect(seqs(connection)).toHaveLength(2000);
    expect(seqs(connection).at(-1)).toBe(2501);
    expect(connection.getSnapshot().older).toBe("more");
    stop();
  });

  it("stops at what the browser keeps, and offers a retry when a read fails", async () => {
    const node = holding(HISTORY_LINES + 5000);
    let failing = true;
    const { connection, socket, stop } = connectBefore("unt_cap", (...args) =>
      failing ? Promise.resolve(undefined) : node(...args),
    );
    socket.frame(line(HISTORY_LINES + 5000));
    socket.frame(ready(HISTORY_LINES + 5000));
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("failed"));
    expect(seqs(connection)).toHaveLength(1);

    failing = false;
    for (let page = 0; page < 30 && connection.getSnapshot().older !== "capped"; page += 1) {
      connection.loadOlder();
      await vi.waitFor(() => expect(connection.getSnapshot().older).not.toBe("loading"));
    }
    expect(connection.getSnapshot().older).toBe("capped");
    expect(seqs(connection)).toHaveLength(HISTORY_LINES);
    stop();
  });

  it("keeps the line it reads before while live lines land, so no gap opens", async () => {
    let answer: (output: Schemas["ConsoleOutput"]) => void = () => undefined;
    const { connection, socket, stop } = connectBefore(
      "unt_race",
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    for (let seq = 1001; seq <= 3000; seq += 1) socket.frame(line(seq));
    socket.frame(ready(3000));
    connection.loadOlder();
    // A busy console prints while the page is on its way: the tail alone would drop 1001.
    for (let seq = 3001; seq <= 3010; seq += 1) socket.frame(line(seq));
    await vi.waitFor(() => expect(seqs(connection).at(-1)).toBe(3010));
    expect(seqs(connection)[0]).toBe(1001);
    answer({
      lines: Array.from({ length: 1000 }, (_, at) => stored(1 + at)),
      oldestSeq: 1,
      latestSeq: 3010,
      truncated: false,
    });
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("start"));
    const shown = seqs(connection);
    expect(shown).toEqual(Array.from({ length: 3010 }, (_, at) => at + 1));
    stop();
  });

  it("keeps every line printed while a tab reading back is hidden, or marks what it skips", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    onTestFinished(() => void vi.unstubAllGlobals());
    const { connection, socket, stop } = connectBefore("unt_hidden", holding(100));
    socket.frame(line(100));
    socket.frame(ready(100));
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("start"));
    // A hidden tab paints no frame, so nothing but the buffer's own bound flushes these.
    for (let seq = 101; seq <= 4200; seq += 1) socket.frame(line(seq));
    socket.frame({ type: "gap", from: 4201, to: 9200 });
    socket.frame(ready(9200));
    expect(seqs(connection)).toEqual(Array.from({ length: 4200 }, (_, at) => at + 1));
    expect(connection.getSnapshot().holes[0]).toEqual({ from: 4201, to: 7200, state: "skipped" });
    stop();
  });

  it("says the tab is full, not that it reached the start, when text fills it", async () => {
    const node = holding(1500);
    const { connection, socket, stop } = connectBefore("unt_text", (...args) =>
      node(...args).then(
        (output) =>
          output && {
            ...output,
            lines: output.lines.map((each) => ({ ...each, text: "x".repeat(12 * 1024) })),
          },
      ),
    );
    socket.frame(line(1500));
    socket.frame(ready(1500));
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("more"));
    // The last page is short, but its oldest lines went to keep under the text cap.
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("capped"));
    expect(seqs(connection)[0]).toBeGreaterThan(1);
    connection.loadOlder();
    expect(connection.getSnapshot().older).toBe("capped");
    stop();
  });

  it("caches only the tail of a long history when it closes", async () => {
    const { connection, socket, stop } = connectBefore("unt_cached", holding(3000));
    socket.frame(line(3000));
    socket.frame(ready(3000));
    connection.loadOlder();
    await vi.waitFor(() => expect(connection.getSnapshot().older).toBe("more"));
    connection.loadOlder();
    await vi.waitFor(() => expect(seqs(connection)).toHaveLength(2001));
    stop();
    const again = connectBefore("unt_cached", holding(3000));
    expect(again.socket.after).toBe(3000);
    again.socket.frame(ready(3000));
    expect(seqs(again.connection)).toHaveLength(2000);
    again.stop();
  });
});
