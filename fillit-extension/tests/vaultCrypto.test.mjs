import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  createEncryptedBackup,
  createVaultLockMeta,
  decryptEncryptedBackup,
  deriveVaultKey,
  encryptJsonWithKey,
  decryptJsonWithKey,
  generateSalt,
  verifyVaultPassphrase,
} from '../core/vaultCrypto.ts';
import {
  clearActiveSessionKey,
  getActiveVaultKey,
  getVaultLockStatus,
  setupVaultLockKey,
  unlockVaultWithPassphrase,
  writeVaultLockMeta,
} from '../core/vaultSession.ts';
import {
  AI_CONFIG_KEY,
  getAiConfig,
  getGraphSnapshot,
  setAiConfig,
  setStoredGraph,
  STORAGE_KEY,
} from '../core/storageBridge.ts';
import { mockPersonas } from '../core/mockKnowledgeGraph.ts';
import { transformValue } from '../core/transformationEngine.ts';
import { matchGraph } from '../core/matcherEngine.ts';

function createDefaultGraph() {
  return {
    version: 1,
    updatedAt: Date.now(),
    isUserModified: false,
    activePersonaId: mockPersonas[0].id,
    personas: structuredClone(mockPersonas),
    projects: [],
    learnedFields: [],
  };
}

function collectTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('Vault PBKDF2 + AES-256-GCM key derivation and passphrase verification', async () => {
  const salt = generateSalt(16);
  const { key } = await deriveVaultKey('pin-2468', salt, 10_000);
  const env = await encryptJsonWithKey(key, { secret: 'hello-vault' }, 'unit-aad');
  const dec = await decryptJsonWithKey(key, env, 'unit-aad');
  assert.deepEqual(dec, { secret: 'hello-vault' });

  const { meta } = await createVaultLockMeta('master-pin-99', 10_000);
  assert.equal(meta.enabled, true);
  await assert.doesNotReject(() => verifyVaultPassphrase('master-pin-99', meta));
  await assert.rejects(() => verifyVaultPassphrase('wrong-pin', meta), /Incorrect Vault PIN/);
});

test('Encrypted .fillit backup export and decrypt rejects wrong passwords', async () => {
  const graph = createDefaultGraph();
  const backup = await createEncryptedBackup(
    'backup-pass-123',
    {
      graph,
      aiConfig: { provider: 'gemini', apiKey: 'AIza-test-secret', model: 'gemini-2.0-flash' },
      documents: [
        {
          id: 'doc-1',
          name: 'resume.pdf',
          mimeType: 'application/pdf',
          category: 'Resume',
          createdAt: 1000,
          updatedAt: 2000,
          base64: 'JVBERi0xLjQK',
        },
      ],
    },
    10_000,
  );

  assert.equal(backup.format, 'fillit-backup');
  assert.equal(backup.version, 1);
  assert.ok(!JSON.stringify(backup).includes('AIza-test-secret'));

  const restored = await decryptEncryptedBackup('backup-pass-123', backup);
  assert.equal(restored.aiConfig?.apiKey, 'AIza-test-secret');
  assert.equal(restored.documents.length, 1);
  assert.equal(restored.graph.personas.length, graph.personas.length);

  await assert.rejects(() => decryptEncryptedBackup('bad-pass', backup), /Incorrect backup password/);
});

test('storageBridge encrypts graph and AI config when Vault lock is active and gates locked reads', async () => {
  const extLocalMap = new Map();
  const webLocalMap = new Map();
  const sessionMap = new Map();
  const storageListeners = new Set();
  const prevBrowser = globalThis.browser;
  const prevLocalStorage = globalThis.localStorage;

  globalThis.localStorage = {
    getItem(k) { return webLocalMap.has(k) ? webLocalMap.get(k) : null; },
    setItem(k, v) { webLocalMap.set(k, String(v)); },
    removeItem(k) { webLocalMap.delete(k); },
  };
  globalThis.browser = {
    storage: {
      local: {
        async get(k) { return { [k]: extLocalMap.get(k) }; },
        async set(items) { for (const [k, v] of Object.entries(items)) extLocalMap.set(k, v); },
        async remove(k) { extLocalMap.delete(k); },
      },
      session: {
        async get(k) { return { [k]: sessionMap.get(k) }; },
        async set(items) { for (const [k, v] of Object.entries(items)) sessionMap.set(k, v); },
        async remove(k) { sessionMap.delete(k); },
      },
      onChanged: {
        addListener(fn) { storageListeners.add(fn); },
        removeListener(fn) { storageListeners.delete(fn); },
      },
    },
  };

  try {
    await setupVaultLockKey('vault-pin-777');
    const graph = createDefaultGraph();
    await setStoredGraph(graph);
    await setAiConfig({ provider: 'groq', apiKey: 'gsk-secret-key', model: 'llama-3.1-8b-instant' });

    // Stored payloads must be encrypted envelopes, and web localStorage must stay empty
    const rawStoredGraph = extLocalMap.get(STORAGE_KEY);
    const rawStoredAi = extLocalMap.get(AI_CONFIG_KEY);
    assert.equal(rawStoredGraph.encrypted, true);
    assert.equal(rawStoredAi.encrypted, true);
    assert.equal(webLocalMap.has(STORAGE_KEY), false);
    assert.equal(webLocalMap.has(AI_CONFIG_KEY), false);
    assert.ok(!JSON.stringify(rawStoredAi).includes('gsk-secret-key'));

    // Unlocked reads decrypt transparently
    const decGraph = await getGraphSnapshot();
    const decAi = await getAiConfig();
    assert.equal(decGraph?.personas[0]?.profile.fullName, graph.personas[0]?.profile.fullName);
    assert.equal(decAi.apiKey, 'gsk-secret-key');

    // Lock clears RAM session key and blocks reads
    await clearActiveSessionKey();
    assert.equal(sessionMap.size, 0);
    assert.equal(await getActiveVaultKey(), null);
    assert.deepEqual(await getVaultLockStatus(), { enabled: true, locked: true });
    assert.equal(await getGraphSnapshot(), null);
    assert.equal((await getAiConfig()).apiKey, '');

    // Unlock restores access via PBKDF2
    await unlockVaultWithPassphrase('vault-pin-777');
    assert.deepEqual(await getVaultLockStatus(), { enabled: true, locked: false });
    assert.equal((await getAiConfig()).apiKey, 'gsk-secret-key');

    await writeVaultLockMeta(null);
    await clearActiveSessionKey();
  } finally {
    globalThis.browser = prevBrowser;
    globalThis.localStorage = prevLocalStorage;
  }
});

test('CGPA-to-percentage conversion and matching work for exam/scholarship portals', () => {
  const graph = createDefaultGraph();
  const baseContext = (explicitText, fieldType = 'text') => ({
    tagName: 'input',
    fieldType,
    name: 'marks',
    id: 'marks',
    autocomplete: '',
    isDropdownField: false,
    explicitText,
    nearbyText: [],
    sectionText: ['Academic Details'],
    helperText: [],
    errorText: [],
    pageTitle: 'Scholarship Portal',
    pageCompany: 'National Portal',
  });

  // 10-point Indian CGPA -> Percentage (CBSE * 9.5)
  const pctMatches = matchGraph(baseContext(['Aggregate Percentage (%)']), graph);
  assert.ok(pctMatches.length >= 1);
  assert.equal(
    transformValue('cgpa', '8.85', baseContext(['10th/B.Tech Percentage (%)'])),
    '84.08',
  );

  // 4-point GPA -> Percentage (* 25)
  assert.equal(
    transformValue('gpa', '3.6', baseContext(['Marks %'], 'number')),
    '90',
  );

  // Explicit CGPA prompt stays CGPA
  assert.equal(
    transformValue('cgpa', '8.85', baseContext(['Current CGPA (0.00 format)'])),
    '8.85',
  );
});

test('bfcache compliance: content scripts contain no unload listeners or direct WebSockets', () => {
  const contentDir = path.resolve('entrypoints/content');
  const files = collectTsFiles(contentDir);
  assert.ok(files.length > 0);
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.ok(!/\b(beforeunload|unload)\b/.test(src), `Unexpected unload listener in ${file}`);
    assert.ok(!/\bnew\s+WebSocket\b/.test(src), `Unexpected WebSocket in content script ${file}`);
  }
});
