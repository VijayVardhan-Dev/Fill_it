# FillIt Cross-Network Bridge Relay (Cloudflare Worker + Durable Object)

Zero-knowledge encrypted relay for transferring photos and files between your phone (on cellular or another Wi-Fi) and your laptop.

The AES-256-GCM decryption key stays strictly in the QR URL fragment (`#k=...`) and is **never** sent to this Worker.

## Deploy in 3 Steps (Free Tier Compatible)

1. Install dependencies:
   ```bash
   cd relay-worker
   npm install
   ```
2. Log in to Cloudflare:
   ```bash
   npx wrangler login
   ```
3. Deploy:
   ```bash
   npx wrangler deploy
   ```

Wrangler will print your Worker URL, e.g.:
`https://fillit-bridge-relay.<your-subdomain>.workers.dev`

Paste that URL into **FillIt -> Knowledge Vault -> File Bridge -> Relay Settings**, and it will work in both dev and production extension builds across any network.
