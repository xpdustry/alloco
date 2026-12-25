import * as Layer from "effect/Layer";
import { Socket } from "effect/socket";

type Listen = Parameters<Socket.WebSocketLike["addEventListener"]>;

/**
 * Connects once something listens for `open`. `Socket.fromWebSocket` can yield between making a
 * socket and listening, and then waits 10 seconds for an `open` that already came.
 */
const connectOnceHeard = (
  url: string,
  protocols?: string | Array<string>,
): Socket.WebSocketLike => {
  let socket: WebSocket | undefined;
  let early: ReadonlyArray<Listen> = [];
  return {
    get readyState() {
      return socket?.readyState ?? 0;
    },
    addEventListener: (...listen) => {
      if (socket !== undefined) return socket.addEventListener(...listen);
      early = [...early, listen];
      if (listen[0] !== "open") return;
      socket = new globalThis.WebSocket(url, protocols);
      socket.binaryType = "arraybuffer";
      for (const each of early) socket.addEventListener(...each);
    },
    removeEventListener: (type, listener) => {
      socket?.removeEventListener(type, listener);
      early = early.filter(([name, held]) => name !== type || held !== listener);
    },
    send: (data) => socket?.send(data),
    close: (code, reason) => socket?.close(code, reason),
  };
};

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
  if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
    throw new TypeError("A browser cannot send headers with a WebSocket");
  }
  return connectOnceHeard(url, options);
});
