/**
 * Bounds inbound and outbound WebSocket memory below Effect's `Socket`, and keeps idle peers alive.
 * Effect's writer forwards frames straight to `ws.send` without backpressure, so a stalled peer
 * would otherwise buffer outbound frames in memory without limit.
 */
import * as Effect from "effect/Effect";
import { HttpEffect, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Predicate from "effect/Predicate";
import * as Ws from "ws";

/** Maximum inbound WebSocket frame size accepted from clients. */
export const MAX_INBOUND_BYTES = 16 * 1024;

/** Maximum unsent outbound bytes buffered per peer before terminating the socket. */
export const MAX_PENDING_BYTES = 1024 * 1024;

type Data = Parameters<Ws.WebSocket["send"]>[0];
type SendOptions = Exclude<Parameters<Ws.WebSocket["send"]>[1], undefined>;
type Callback = (err?: Error) => void;

const encoder = new TextEncoder();

const sizeOf = (data: Data) => {
  if (typeof data === "string") return encoder.encode(data).byteLength;
  return ArrayBuffer.isView(data) || data instanceof ArrayBuffer ? data.byteLength : 0;
};

/**
 * Cloudflare closes a proxied WebSocket that carries no frame for 100 seconds, so an idle console
 * tab is pinged well within that; browsers answer pings with pongs on their own (RFC 6455 5.5.2).
 */
const PING_INTERVAL_MS = 30_000;

/**
 * Upgraded sockets whose reading may pause for as long as their peer likes, as a forwarded
 * connection's does under backpressure: a paused `ws` reads no frame, pongs and pings included. Their
 * silence is excused while they were paused; otherwise a ping from the peer counts as an answer,
 * since a peer whose own reading is paused cannot pong but still pings. On any other socket it does
 * not: a console whose reader is stuck is cut.
 */
const patient = new WeakSet<object>();

/** Excuses the upgraded `socket`'s silence while paused; call it before or during the upgrade. */
export const tolerateSilence = (socket: object) => {
  patient.add(socket);
};

/** `ws` keeps the socket it was given on `_socket` (ws 8, pinned). */
const socketOf = (ws: Ws.WebSocket): unknown =>
  Predicate.hasProperty(ws, "_socket") ? ws._socket : undefined;

const isPatient = (ws: Ws.WebSocket) => {
  const socket = socketOf(ws);
  return typeof socket === "object" && socket !== null && patient.has(socket);
};

/**
 * Answers the peer's pings, the latest alone once an earlier pong is on its way (RFC 6455 5.5.3).
 * `ws` on its own queues one for each, which for a peer that reads nothing ends in a cut after 60, or
 * without that limit in memory the peer decides on.
 */
const answerPings = (ws: Ws.WebSocket) => {
  let sending = false;
  let latest: Buffer | undefined;
  const answer = (data: Buffer) => {
    sending = true;
    ws.pong(data, false, () => {
      sending = false;
      const next = latest;
      latest = undefined;
      if (next !== undefined && ws.readyState === Ws.WebSocket.OPEN) answer(next);
    });
  };
  ws.on("ping", (data: Buffer) => {
    if (sending) latest = data;
    else if (ws.readyState === Ws.WebSocket.OPEN) answer(data);
  });
};

/**
 * Pings `ws` every `intervalMs` once it opens. It ends a peer from which nothing came since the last
 * ping, no message or pong, and on a patient socket no ping, unless that one was paused meanwhile.
 */
const keepAlive = (ws: Ws.WebSocket, intervalMs: number) => {
  let heard = true;
  let held = false;
  let pinging: ReturnType<typeof setInterval> | undefined;
  const hear = () => {
    heard = true;
  };
  // A pong waits behind what the peer sent before it, so its data counts too.
  ws.on("pong", hear).on("message", hear);
  ws.on("ping", () => {
    if (isPatient(ws)) hear();
  });
  answerPings(ws);
  ws.once("open", () => {
    // oxlint-disable-next-line effecttsgo/global-timers -- ws calls this class from its own event loop callbacks, outside any Effect runtime.
    pinging = setInterval(() => {
      if (!heard && !((held || ws.isPaused) && isPatient(ws))) {
        ws.terminate();
        return;
      }
      heard = false;
      held = ws.isPaused;
      ws.ping();
    }, intervalMs);
    pinging.unref();
  });
  ws.once("close", () => clearInterval(pinging));
  return {
    intervalMs,
    /** Notes that reading paused, so this interval's silence may be the pause's. */
    hold: () => {
      held = true;
    },
  };
};

const boundedWebSocket = (pingIntervalMs: number) =>
  /**
   * Terminates a peer whose unsent backlog would exceed `MAX_PENDING_BYTES`, using `terminate()`
   * instead of a close frame because a close frame would queue behind unread data. Pings it every
   * `pingIntervalMs` once open, and terminates it when the previous ping went unanswered.
   */
  class BoundedWebSocket extends Ws.WebSocket {
    // Runs as the server builds the socket, before it opens it.
    readonly heartbeat = keepAlive(this, pingIntervalMs);

    override pause(): void {
      this.heartbeat.hold();
      super.pause();
    }

    override send(data: Data, cb?: Callback): void;
    override send(data: Data, options: SendOptions, cb?: Callback): void;
    override send(data: Data, optionsOrCb?: SendOptions | Callback, cb?: Callback): void {
      if (
        this.readyState === Ws.WebSocket.OPEN &&
        this.bufferedAmount + sizeOf(data) > MAX_PENDING_BYTES
      ) {
        this.terminate();
        return;
      }
      if (typeof optionsOrCb === "function") super.send(data, optionsOrCb);
      else super.send(data, optionsOrCb ?? {}, cb);
    }
  };

export const serverOptionsWith = ({ pingIntervalMs }: { readonly pingIntervalMs: number }) => {
  if (!(Number.isFinite(pingIntervalMs) && pingIntervalMs > 0)) {
    throw new RangeError(`pingIntervalMs must be a positive number, got ${pingIntervalMs}`);
  }
  return {
    maxPayload: MAX_INBOUND_BYTES,
    // `answerPings` does it, with one pong waiting at most.
    autoPong: false,
    WebSocket: boundedWebSocket(pingIntervalMs),
  } as const;
};

export const serverOptions = serverOptionsWith({ pingIntervalMs: PING_INTERVAL_MS });

/**
 * Upgrades `request`. The peer has its 101 from here on, so that is what the request is logged as,
 * whatever ends the session: a node that stops would otherwise log each open one as an error.
 */
export const upgrade = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.orDie(request.upgrade).pipe(
    Effect.tap(() =>
      HttpEffect.appendPreResponseHandler(() =>
        Effect.succeed(HttpServerResponse.empty({ status: 101 })),
      ),
    ),
  );
