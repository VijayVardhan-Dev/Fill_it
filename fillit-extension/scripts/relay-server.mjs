import http from 'node:http';
import { createNodeRelay } from './relay-core.mjs';
import { detectLanIp } from './lan-ip.mjs';

const port = Number(process.env.RELAY_PORT ?? process.env.PORT ?? 3000);
const host = process.env.HOST ?? '::';
const lanIp = detectLanIp();

const relay = createNodeRelay({ serveRootAsBridge: true });

const server = http.createServer((req, res) => {
  void relay.middleware(req, res, () => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
});

server.on('upgrade', (req, socket, head) => {
  const handled = relay.handleUpgrade(req, socket, head);
  if (!handled) {
    socket.destroy();
  }
});

server.listen({ port, host, ipv6Only: false }, () => {
  console.log('');
  console.log('  FillIt Standalone File Bridge Relay');
  console.log(`  Local:    http://127.0.0.1:${port}/bridge`);
  console.log(`  LAN IP:   http://${lanIp}:${port}/bridge`);
  console.log(`  Relay:    http://${lanIp}:${port}`);
  console.log('');
  console.log('  Paste the Relay URL into FillIt -> Knowledge Vault -> Bridge Settings');
  console.log('  if using a production build on the same Wi-Fi.');
  console.log('');
});

function shutdown() {
  relay.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
