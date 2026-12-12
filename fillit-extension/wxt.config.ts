import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { createNodeRelay } from './scripts/relay-core.mjs';
import { detectLanIp } from './scripts/lan-ip.mjs';

const DEV_PORT = Number(process.env.PORT) || 3000;
const LAN_IP = detectLanIp();
const LAN_ORIGIN = `http://${LAN_IP}:${DEV_PORT}`;

// See https://wxt.dev/api/config.html
export default defineConfig({
  manifestVersion: 3,
  manifest: {
    name: 'FillIt',
    permissions: ['storage', 'tabs', 'activeTab', 'downloads', 'offscreen'],
    host_permissions: ['<all_urls>'],
  },
  webExt: {
    chromiumProfile: path.resolve('.wxt/chrome-profile'),
    keepProfileChanges: true,
  },
  modules: ['@wxt-dev/module-react'],
  // Tailwind is compiled by Vite; content-script CSS is injected into its UI
  // Shadow Root by WXT rather than added to the host page.
  vite: () => ({
    plugins: [
      tailwindcss(),
      {
        name: 'fillit-lan-same-origin-html',
        apply: 'serve',
        enforce: 'post',
        transformIndexHtml(html: string, ctx) {
          // Only rewrite bridge HTML when served over HTTP (LAN/tunnel), never
          // during WXT's chrome-extension:// dev HTML pre-render.
          if (!ctx?.originalUrl?.startsWith('/entrypoints/bridge/')) return html;
          return html
            .replaceAll(`${LAN_ORIGIN}/`, '/')
            .replaceAll(`http://localhost:${DEV_PORT}/`, '/');
        },
      },
      {
        name: 'fillit-bridge-relay',
        configureServer(server) {
          const relay = createNodeRelay({ serveRootAsBridge: false });
          server.middlewares.use((req, res, next) => {
            void relay.middleware(req, res, next);
          });
          server.httpServer?.on('upgrade', (req, socket, head) => {
            relay.handleUpgrade(req, socket, head);
          });
          server.httpServer?.on('close', () => {
            relay.close();
          });
        },
      },
    ],
    // Expose LAN & optional cloud relay origins to client-side code.
    define: {
      'import.meta.env.VITE_LAN_ORIGIN': JSON.stringify(LAN_ORIGIN),
      'import.meta.env.VITE_RELAY_URL': JSON.stringify(process.env.VITE_RELAY_URL ?? ''),
    },
    server: {
      host: true,
      port: DEV_PORT,
      strictPort: true,
      // Accept connections from any hostname (LAN IP, tunnel domains, etc.).
      allowedHosts: true,
      // Expose the dynamically detected LAN IP so WXT's dev HTML works
      // when opened from a phone on the same Wi-Fi network.
      origin: LAN_ORIGIN,
      cors: true,
      headers: { 'Access-Control-Allow-Origin': '*' },
    },
  }),
});
