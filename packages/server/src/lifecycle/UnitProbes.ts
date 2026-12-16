/**
 * The readiness checks alloco makes itself: a TCP connect or one HTTP request from the node to the
 * unit's own address on its project's bridge. Each is bounded by a hard timer and never fails:
 * whatever goes wrong is the answer.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- one bare GET on a fresh socket, redirects unfollowed, under this module's own deadline: no client, pool or retry.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { Catalog } from "@alloco/contract";
import * as Effect from "effect/Effect";

export type Check = Extract<Catalog.UnitReadiness, { readonly type: "tcp" | "http" }>;

export interface Answer {
  readonly ok: boolean;
  readonly detail: string;
}

/** Asks the unit at `address` once. */
export type Probe = (address: string, check: Check) => Effect.Effect<Answer>;

const timeoutOf = (check: Check) =>
  1000 * (check.probeTimeoutSeconds ?? Catalog.READINESS_DEFAULTS.probeTimeoutSeconds);

const codeOf = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "error";

export const unreachable = (port: number, error: unknown): Answer => {
  const code = codeOf(error);
  return {
    ok: false,
    detail:
      code === "ECONNREFUSED"
        ? `Port ${port} refused the connection.`
        : `Port ${port} could not be reached (${code}).`,
  };
};

const silent = (port: number, timeoutMs: number): Answer => ({
  ok: false,
  detail: `Port ${port} did not answer within ${timeoutMs / 1000} s.`,
});

/** Runs `ask`, answering `silent` if it has not answered by the check's timeout. */
const bounded = (
  check: Check,
  ask: (answer: (found: Answer) => void, timeoutMs: number) => { readonly destroy: () => unknown },
) =>
  Effect.callback<Answer>((resume) => {
    const timeoutMs = timeoutOf(check);
    const open: Array<{ readonly destroy: () => unknown }> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let answered = false;
    const close = () => {
      answered = true;
      clearTimeout(timer);
      for (const asked of open) asked.destroy();
    };
    const answer = (found: Answer) => {
      if (answered) return;
      close();
      resume(Effect.succeed(found));
    };
    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- the deadline lives beside the socket it destroys, inside one callback; an Effect timeout would leave the socket to its finalizer.
    timer = setTimeout(() => answer(silent(check.port, timeoutMs)), timeoutMs);
    open.push(ask(answer, timeoutMs));
    return Effect.sync(close);
  });

const tcp = (address: string, check: Check) =>
  bounded(check, (answer) => {
    const socket = NodeNet.connect({ host: address, port: check.port });
    socket.once("connect", () =>
      answer({ ok: true, detail: `Port ${check.port} accepts connections.` }),
    );
    socket.once("error", (error) => answer(unreachable(check.port, error)));
    return socket;
  });

const MAX_HEADER_BYTES = 8 * 1024;

/** Node's client reports interim 1xx responses apart: `status` is always the final one. */
const expected = (status: number, wanted: number | undefined) =>
  wanted === undefined ? status >= 200 && status < 400 : status === wanted;

const http = (address: string, check: Extract<Check, { readonly type: "http" }>) =>
  bounded(check, (answer, timeoutMs) => {
    const request = NodeHttp.request(
      {
        host: address,
        port: check.port,
        path: check.path,
        method: "GET",
        agent: false,
        timeout: timeoutMs,
        // The answer is the status line: the body is never read, and headers past this fail it.
        maxHeaderSize: MAX_HEADER_BYTES,
        headers: { connection: "close", "user-agent": "alloco-readiness" },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        answer({
          ok: expected(status, check.expectedStatus),
          detail: `GET ${check.path} on port ${check.port} answered ${status}.`,
        });
      },
    );
    request.once("error", (error) => answer(unreachable(check.port, error)));
    request.end();
    return request;
  });

export const live: Probe = (address, check) =>
  check.type === "tcp" ? tcp(address, check) : http(address, check);

/** For a fake node, whose units have no bridge to be asked over: every check answers yes. */
export const accepting: Probe = (_address, check) =>
  Effect.succeed({ ok: true, detail: `Port ${check.port} accepts connections.` });
