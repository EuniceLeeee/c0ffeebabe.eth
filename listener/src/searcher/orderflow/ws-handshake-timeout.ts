/**
 * Shared pre-open WebSocket handshake timeout for orderflow collectors. A remote that accepts TCP
 * but never completes the WS upgrade must not hang listener activation forever: once the timeout
 * elapses while the socket is still CONNECTING, `onTimeout` fails the pending start and the caller
 * closes the socket (its normal close/reconnect path then runs).
 */
const WS_CONNECTING = 0;

export function armPreOpenHandshakeTimeout(input: {
  readonly ws: { readonly readyState: number };
  readonly isCurrent: () => boolean;
  readonly timeoutMs: number;
  readonly onTimeout: () => void;
}): () => void {
  const timer = setTimeout(() => {
    if (!input.isCurrent() || input.ws.readyState !== WS_CONNECTING) return;
    input.onTimeout();
  }, Math.max(1, input.timeoutMs));
  timer.unref?.();
  return () => clearTimeout(timer);
}
