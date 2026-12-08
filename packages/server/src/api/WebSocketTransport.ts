/**
 * Bounds inbound and outbound WebSocket memory below Effect's `Socket`, and keeps idle peers alive.
 * Effect's writer forwards frames straight to `ws.send` without backpressure, so a stalled peer
 * would otherwise buffer outbound frames in memory without limit.
 */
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

/** Pings `ws` every `intervalMs` once it opens; a ping still unanswered at the next one ends it. */
const keepAlive = (ws: Ws.WebSocket, intervalMs: number) => {
  let answered = true;
  let pinging: ReturnType<typeof setInterval> | undefined;
  ws.on("pong", () => {
    answered = true;
  });
  ws.once("open", () => {
    // oxlint-disable-next-line effecttsgo/global-timers -- ws calls this class from its own event loop callbacks, outside any Effect runtime.
    pinging = setInterval(() => {
      if (!answered) {
        ws.terminate();
        return;
      }
      answered = false;
      ws.ping();
    }, intervalMs);
    pinging.unref();
  });
  ws.once("close", () => clearInterval(pinging));
  return { intervalMs };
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
  return { maxPayload: MAX_INBOUND_BYTES, WebSocket: boundedWebSocket(pingIntervalMs) } as const;
};

export const serverOptions = serverOptionsWith({ pingIntervalMs: PING_INTERVAL_MS });
