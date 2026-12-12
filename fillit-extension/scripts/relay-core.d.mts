import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

export function createNodeRelay(options?: { serveRootAsBridge?: boolean }): {
  middleware: (req: IncomingMessage, res: ServerResponse, next?: () => void) => Promise<void>;
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  close: () => void;
};
