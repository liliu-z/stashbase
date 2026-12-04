import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { isAllowedLoopbackHost } from './middleware/renderer-origin.ts';

export type WebSocketUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** One canonical Agent endpoint. Vite owns only the root HMR socket, so a
 * retired or misspelled Agent route cannot fall through to another owner. */
export function createWebSocketUpgradeHandler({
  allowedOrigins,
  allowedPort,
  agentUpgrade,
  viteUpgrade,
}: {
  allowedOrigins: ReadonlySet<string>;
  allowedPort?: number;
  agentUpgrade: WebSocketUpgrade;
  viteUpgrade?: WebSocketUpgrade;
}): WebSocketUpgrade {
  return (request, socket, head) => {
    if (!isAllowedLoopbackHost(request.headers.host, allowedPort)) {
      socket.destroy();
      return;
    }
    const origin = request.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      socket.destroy();
      return;
    }
    const pathname = (request.url ?? '').split('?')[0];
    if (pathname === '/ws/agent') {
      agentUpgrade(request, socket, head);
    } else if (pathname === '/' && viteUpgrade) {
      viteUpgrade(request, socket, head);
    } else {
      socket.destroy();
    }
  };
}
