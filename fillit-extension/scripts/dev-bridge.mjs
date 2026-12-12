import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLanIp } from './lan-ip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const wxtBin = path.join(rootDir, 'node_modules', 'wxt', 'bin', 'wxt.mjs');

const port = Number(process.env.PORT ?? 3000);
const lanIp = detectLanIp();
const bridgePath = '/entrypoints/bridge/index.html';
const lanOnly = process.argv.includes('--lan');

function killProcessTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // Fallback to child.kill()
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore
  }
}

function spawnWxt(extraEnv = {}) {
  return spawn(process.execPath, [wxtBin, '--host', '::'], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: String(port),
      ...extraEnv,
    },
  });
}

async function waitForServer(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // Server still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`WXT dev server did not become available on port ${port} within ${timeoutMs / 1000}s.`);
}

async function startCloudflaredTunnel() {
  return new Promise((resolve, reject) => {
    const cf = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    let buffer = '';
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(cf);
      reject(new Error('cloudflared did not produce a public URL within 30 seconds.'));
    }, 30_000);

    function onData(chunk) {
      buffer += chunk.toString();
      const match = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({ cf, publicUrl: match[0] });
      }
    }

    cf.stderr.on('data', onData);
    cf.stdout.on('data', onData);
    cf.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`Could not launch cloudflared (${err.message}).`));
    });
    cf.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`cloudflared exited with code ${code} before producing a URL.`));
    });
  });
}

let activeWxt = spawnWxt();
let activeCf = null;

function shutdown() {
  killProcessTree(activeCf);
  killProcessTree(activeWxt);
}

process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });

if (lanOnly) {
  try {
    await waitForServer();
    console.log('');
    console.log('  FillIt File Bridge — LAN Mode (same Wi-Fi)');
    console.log(`  Bridge URL: http://${lanIp}:${port}${bridgePath}`);
    console.log(`  Standalone: http://${lanIp}:${port}/bridge`);
    console.log('');
    activeWxt.on('exit', (code) => process.exit(code ?? 0));
  } catch (err) {
    console.error(err);
    shutdown();
    process.exit(1);
  }
} else {
  try {
    await waitForServer();
    const tunnel = await startCloudflaredTunnel();
    activeCf = tunnel.cf;

    // Cleanly stop initial WXT before restarting with VITE_PUBLIC_TUNNEL_URL
    const exitPromise = new Promise((resolve) => activeWxt.once('exit', resolve));
    killProcessTree(activeWxt);
    await exitPromise;

    activeWxt = spawnWxt({ VITE_PUBLIC_TUNNEL_URL: tunnel.publicUrl });
    await waitForServer();

    console.log('');
    console.log('  FillIt File Bridge — Tunnel Mode (any network)');
    console.log(`  Public URL: ${tunnel.publicUrl}${bridgePath}`);
    console.log(`  LAN URL:    http://${lanIp}:${port}${bridgePath}`);
    console.log('');
    activeWxt.on('exit', (code) => {
      killProcessTree(activeCf);
      process.exit(code ?? 0);
    });
  } catch (err) {
    console.error('');
    console.error('  Tunnel setup unavailable:', err instanceof Error ? err.message : err);
    console.error('  Options for cross-network transfers:');
    console.error('    1. Deploy relay-worker (Cloudflare Worker + Durable Object) and paste its URL in Knowledge Vault.');
    console.error('    2. Or install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    console.error(`  Continuing in LAN-only mode: http://${lanIp}:${port}${bridgePath}`);
    console.error('');
    activeWxt.on('exit', (code) => process.exit(code ?? 0));
  }
}
