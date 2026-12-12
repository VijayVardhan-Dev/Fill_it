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

function spawnWxt() {
  return spawn(process.execPath, [wxtBin, '--host', '::'], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: String(port),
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

const activeWxt = spawnWxt();
let ready = false;

function shutdown() {
  killProcessTree(activeWxt);
}

activeWxt.on('exit', (code) => {
  if (!ready) {
    console.error(`WXT dev server exited early with code ${code ?? 1}.`);
  }
  process.exit(code ?? 0);
});

process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });

try {
  await waitForServer();
  ready = true;
  console.log('');
  console.log('  FillIt File Bridge — Same Wi-Fi LAN Mode');
  console.log(`  Bridge URL: http://${lanIp}:${port}${bridgePath}`);
  console.log(`  Standalone: http://${lanIp}:${port}/bridge`);
  console.log('  Both phone and laptop must be on the same Wi-Fi network.');
  console.log('');
} catch (err) {
  console.error(err);
  shutdown();
  process.exit(1);
}
