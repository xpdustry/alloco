/**
 * Bounds inbound and outbound WebSocket memory below Effect's `Socket`.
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
 * Terminates a peer whose unsent backlog would exceed `MAX_PENDING_BYTES`.
 * Uses `terminate()` instead of a close frame because a close frame would queue behind unread data.
 */
class BoundedWebSocket extends Ws.WebSocket {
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
}

export const serverOptions = {
  maxPayload: MAX_INBOUND_BYTES,
  WebSocket: BoundedWebSocket,
} as const;
