import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { createUuid } from '../../core/aesGcm';
import {
  deleteVaultFile,
  ensureVaultSeeded,
  getReceivedFileRecord,
  getVaultFileRecord,
  listReceivedFilesMeta,
  listVaultFilesMeta,
  saveVaultFileBlob,
} from '../../core/binaryStore';
import { parseResumeText } from '../../core/aiCoPilotEngine';
import { normalizeRelayUrl } from '../../core/pipeBridge';
import {
  getAiConfig,
  getBridgeConfig,
  getGraphSnapshot,
  sendGraphMessage,
  sendRuntimeMessage,
  setAiConfig,
  subscribeToBridgeStorage,
  subscribeToGraph,
} from '../../core/storageBridge';
import type {
  AiConfig,
  BridgeConfig,
  BridgeMode,
  BridgeSessionState,
  KnowledgeGraph,
  Persona,
  ReceivedFileMeta,
  VaultFileMeta,
} from '../../core/types';

const emptyPersona = (): Persona => ({
  id: createUuid(),
  name: 'New persona',
  headline: 'Custom profile',
  profile: {
    fullName: '', firstName: '', lastName: '', email: '', phone: '', phoneE164: '', phoneNational: '',
    city: '', state: '', country: '', streetAddress: '', company: '', jobTitle: '', website: '',
    github: '', linkedin: '', portfolio: '', degree: '', school: '', cgpa: '', graduationDate: '',
    startDate: '', dateOfBirth: '', yearsExperience: '', bio: '',
  },
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function VaultThumbnail({ id, mimeType, name, source }: { id: string; mimeType: string; name: string; source: 'received' | 'vault' }) {
  const [url, setUrl] = useState('');
  const isImage = mimeType.startsWith('image/');

  useEffect(() => {
    if (!isImage) return;
    let objectUrl = '';
    let active = true;
    const loader = source === 'received' ? getReceivedFileRecord(id) : getVaultFileRecord(id);
    void loader.then((rec) => {
      if (!active || !rec) return;
      objectUrl = URL.createObjectURL(rec.blob);
      setUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, isImage, source]);

  if (isImage && url) {
    return <img className="vault-thumb" src={url} alt={name} />;
  }
  const ext = name.split('.').pop()?.toUpperCase().slice(0, 4) || 'FILE';
  return <span className="vault-file-badge">{ext}</span>;
}

export function VaultApp() {
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [saved, setSaved] = useState(false);
  const [aiConfig, setAiConfigState] = useState<AiConfig>({ provider: 'local', apiKey: '', model: 'gemini-2.0-flash' });
  const [resumeText, setResumeText] = useState('');
  const [importStatus, setImportStatus] = useState('');

  const [documents, setDocuments] = useState<VaultFileMeta[]>([]);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [bridgeConfig, setBridgeConfigState] = useState<BridgeConfig>({
    mode: 'auto',
    cloudRelayUrl: '',
    lanRelayUrl: '',
    autoDownload: false,
  });
  const [cloudInput, setCloudInput] = useState('');
  const [lanInput, setLanInput] = useState('');
  const [relayTestStatus, setRelayTestStatus] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const qrRef = useRef<HTMLCanvasElement>(null);

  const refreshBridgeFiles = async () => {
    const [docs, rec] = await Promise.all([listVaultFilesMeta(), listReceivedFilesMeta()]);
    setDocuments(docs);
    setReceivedFiles(rec);
  };

  useEffect(() => {
    void getGraphSnapshot().then((snapshot) => {
      if (snapshot) {
        setGraph(snapshot);
        setSelectedId(snapshot.activePersonaId);
      }
    });
    void getAiConfig().then(setAiConfigState);
    void ensureVaultSeeded().then(setDocuments);
    void listReceivedFilesMeta().then(setReceivedFiles);
    void getBridgeConfig().then((cfg) => {
      setBridgeConfigState(cfg);
      setCloudInput(cfg.cloudRelayUrl);
      setLanInput(cfg.lanRelayUrl);
    });
    void sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' }).then((state) => {
      if (state) setBridgeState(state);
    });

    const unsubGraph = subscribeToGraph((snapshot) => {
      setGraph(snapshot);
      setSelectedId((current) => current || snapshot.activePersonaId);
    });
    const unsubBridge = subscribeToBridgeStorage({
      onState: setBridgeState,
      onFilesChanged: () => void refreshBridgeFiles(),
      onConfig: (cfg) => {
        setBridgeConfigState(cfg);
        setCloudInput(cfg.cloudRelayUrl);
        setLanInput(cfg.lanRelayUrl);
      },
    });
    return () => {
      unsubGraph();
      unsubBridge();
    };
  }, []);

  useEffect(() => {
    if (!bridgeState?.bridgeUrl || !qrRef.current) return;
    void QRCode.toCanvas(qrRef.current, bridgeState.bridgeUrl, { width: 176, margin: 1 });
  }, [bridgeState?.bridgeUrl]);

  if (!graph) return <main className="vault-loading">Loading Knowledge Vault…</main>;
  const persona = graph.personas.find((item) => item.id === selectedId) ?? graph.personas[0]!;

  const update = (patch: Partial<Persona>) => {
    setGraph({
      ...graph,
      updatedAt: Date.now(),
      personas: graph.personas.map((item) => (item.id === persona.id ? { ...item, ...patch } : item)),
    });
    setSaved(false);
  };

  const save = () => {
    if (!graph) return;
    const snapshot = { ...graph, updatedAt: Date.now(), isUserModified: true };
    setGraph(snapshot);
    void sendGraphMessage({ type: 'UPDATE_GRAPH', graph: snapshot }).then(() => setSaved(true));
  };

  const addPersona = () => {
    const next = emptyPersona();
    setGraph({ ...graph, personas: [...graph.personas, next], activePersonaId: next.id });
    setSelectedId(next.id);
  };

  const updateAiConfig = (patch: Partial<AiConfig>) => {
    const next = { ...aiConfig, ...patch };
    setAiConfigState(next);
    void setAiConfig(next);
  };

  const importResume = () => {
    setImportStatus('Parsing locally…');
    void parseResumeText(resumeText).then((profile) => {
      setGraph({
        ...graph,
        updatedAt: Date.now(),
        personas: graph.personas.map((item) => (item.id === persona.id ? { ...item, profile: { ...item.profile, ...profile } } : item)),
      });
      setResumeText('');
      setImportStatus('Profile fields staged. Save changes to commit.');
    }).catch(() => setImportStatus('Could not parse that text.'));
  };

  const updateBridgeSettings = async (patch: Partial<BridgeConfig>) => {
    const next = await sendRuntimeMessage<BridgeConfig>({
      type: 'SET_BRIDGE_CONFIG',
      bridgeConfig: patch,
    });
    if (next) {
      setBridgeConfigState(next);
      setCloudInput(next.cloudRelayUrl);
      setLanInput(next.lanRelayUrl);
    }
    const state = await sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' });
    if (state) setBridgeState(state);
  };

  const testRelayConnection = async () => {
    const target = normalizeRelayUrl(
      bridgeConfig.mode === 'lan' ? (lanInput || cloudInput) : (cloudInput || lanInput),
    );
    if (!target) {
      setRelayTestStatus('Enter a relay URL first.');
      return;
    }
    setRelayTestStatus(`Testing ${target}…`);
    const started = performance.now();
    try {
      const res = await fetch(`${target}/health`, { cache: 'no-store' });
      const ms = Math.round(performance.now() - started);
      if (!res.ok) {
        setRelayTestStatus(`Relay (${target}) returned HTTP ${res.status}`);
        return;
      }
      const data = await res.json() as { ok?: boolean; runtime?: string };
      setRelayTestStatus(
        data.ok
          ? `Connected to ${target} (${data.runtime || 'relay'}, ${ms} ms)`
          : `Unexpected response from ${target} (${ms} ms)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Relay unreachable.';
      setRelayTestStatus(`Failed (${target}): ${msg}`);
    }
  };

  const downloadBlobRecord = async (source: 'received' | 'vault', id: string) => {
    const rec = source === 'received' ? await getReceivedFileRecord(id) : await getVaultFileRecord(id);
    if (!rec) return;
    const url = URL.createObjectURL(rec.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = rec.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <main className="vault">
      <header className="vault-header">
        <div className="vault-brand"><span>F</span><div><strong>FillIt</strong><small>Knowledge Vault</small></div></div>
        <div className="vault-actions">
          <span className="vault-sync">{saved ? 'Saved locally' : 'Local changes'}</span>
          <button onClick={save}>Save changes</button>
        </div>
      </header>
      <div className="vault-layout">
        <aside className="vault-sidebar">
          <p className="vault-eyebrow">PERSONAS</p>
          {graph.personas.map((item) => (
            <button className={item.id === persona.id ? 'vault-persona active' : 'vault-persona'} key={item.id} onClick={() => setSelectedId(item.id)}>
              <span>{item.name.slice(0, 1)}</span><b>{item.name}</b><small>{item.headline}</small>
            </button>
          ))}
          <button className="vault-add" onClick={addPersona}>+ Add persona</button>
          <p className="vault-eyebrow vault-eyebrow--projects">PROJECTS</p>
          <p className="vault-muted">{graph.projects.length} project{graph.projects.length === 1 ? '' : 's'} in your graph</p>
          <p className="vault-eyebrow vault-eyebrow--projects">LEARNED</p>
          <p className="vault-muted">{graph.learnedFields.length} learned field{graph.learnedFields.length === 1 ? '' : 's'}</p>
          <p className="vault-eyebrow vault-eyebrow--projects">FILE BRIDGE</p>
          <p className="vault-muted">{receivedFiles.length} from phone · {documents.length} in vault</p>
        </aside>

        <section className="vault-main">
          <div className="vault-title"><div><p className="vault-eyebrow">IDENTITY</p><h1>{persona.name} profile</h1></div><span className="vault-chip">Indexed locally</span></div>
          <div className="vault-card">
            <div className="vault-grid">
              <label>Display name<input value={persona.name} onChange={(event) => update({ name: event.currentTarget.value })} /></label>
              <label>Headline<input value={persona.headline} onChange={(event) => update({ headline: event.currentTarget.value })} /></label>
              {(['fullName', 'email', 'phone', 'company', 'jobTitle', 'city', 'country', 'website', 'degree', 'school', 'bio'] as const).map((key) => (
                <label key={key}>{key.replace(/[A-Z]/g, (letter) => ` ${letter}`).replace(/^./, (letter) => letter.toUpperCase())}<input value={persona.profile[key]} onChange={(event) => update({ profile: { ...persona.profile, [key]: event.currentTarget.value } })} /></label>
              ))}
            </div>
          </div>

          <div className="vault-title vault-title--section"><div><p className="vault-eyebrow">PHONE TO LAPTOP</p><h2>File Bridge &amp; Relay</h2></div><span className="vault-chip">{bridgeState?.transportMode === 'cloud' ? 'Cloud Relay' : bridgeState?.transportMode === 'lan' ? 'Same Wi-Fi LAN' : 'Setup needed'}</span></div>
          <div className="vault-card vault-bridge-panel">
            <div className="vault-bridge-qr-col">
              {bridgeState?.bridgeUrl ? (
                <canvas ref={qrRef} className="vault-qr-canvas" />
              ) : (
                <div className="vault-qr-placeholder">Configure Cloud Relay or run LAN relay</div>
              )}
              <div className="vault-bridge-btn-row">
                <button
                  type="button"
                  className="vault-btn-secondary"
                  onClick={() => void sendRuntimeMessage<BridgeSessionState>({ type: 'RESET_BRIDGE_SESSION' }).then((s) => s && setBridgeState(s))}
                >
                  New QR Session
                </button>
                {bridgeState?.bridgeUrl && (
                  <button
                    type="button"
                    className="vault-btn-secondary"
                    onClick={() => {
                      void navigator.clipboard.writeText(bridgeState.bridgeUrl);
                      setCopiedUrl(true);
                      setTimeout(() => setCopiedUrl(false), 1500);
                    }}
                  >
                    {copiedUrl ? 'Copied!' : 'Copy Phone Link'}
                  </button>
                )}
              </div>
              <p className="vault-bridge-status">
                {bridgeState?.lastError
                  ? bridgeState.lastError
                  : bridgeState?.connectionState === 'receiving'
                    ? `Receiving ${bridgeState.activeFileName} (${bridgeState.transferProgress}%)`
                    : bridgeState?.peerConnected
                      ? 'Phone connected · E2EE ready'
                      : 'Scan QR from phone on same Wi-Fi or cellular'}
              </p>
            </div>

            <div className="vault-bridge-settings-col">
              <div className="vault-ai-grid">
                <label>
                  Relay Mode
                  <select
                    value={bridgeConfig.mode}
                    onChange={(e) => void updateBridgeSettings({ mode: e.currentTarget.value as BridgeMode })}
                  >
                    <option value="auto">Auto (Cloud Relay if set, else LAN)</option>
                    <option value="cloud">Cloud Relay (Same or Different Network)</option>
                    <option value="lan">Local LAN / Tunnel</option>
                  </select>
                </label>
                <label className="vault-checkbox-field">
                  <span>Auto-download incoming files</span>
                  <input
                    type="checkbox"
                    checked={bridgeConfig.autoDownload}
                    onChange={(e) => void updateBridgeSettings({ autoDownload: e.currentTarget.checked })}
                  />
                </label>
                <label className="vault-ai-key">
                  Cloudflare Worker Relay URL (for cellular / any network)
                  <input
                    value={cloudInput}
                    onChange={(e) => setCloudInput(e.currentTarget.value)}
                    placeholder="https://fillit-bridge-relay.your-subdomain.workers.dev"
                  />
                </label>
                <label className="vault-ai-key">
                  Local LAN Relay URL (optional override, e.g. http://192.168.1.10:3000)
                  <input
                    value={lanInput}
                    onChange={(e) => setLanInput(e.currentTarget.value)}
                    placeholder="Auto-detected in npm run dev:lan"
                  />
                </label>
              </div>
              <div className="vault-import-actions">
                <button
                  type="button"
                  onClick={() => void updateBridgeSettings({ cloudRelayUrl: cloudInput, lanRelayUrl: lanInput })}
                >
                  Save Relay Settings
                </button>
                <button type="button" className="vault-btn-secondary" onClick={() => void testRelayConnection()}>
                  Test Relay
                </button>
                {relayTestStatus && <span>{relayTestStatus}</span>}
              </div>
            </div>
          </div>

          <div className="vault-title vault-title--section"><div><p className="vault-eyebrow">INCOMING QUEUE</p><h2>Received from Phone</h2></div></div>
          <div className="vault-card vault-learned">
            {receivedFiles.map((file) => (
              <div key={file.id} className="vault-file-row">
                <VaultThumbnail id={file.id} mimeType={file.mimeType} name={file.name} source="received" />
                <div className="vault-file-info">
                  <b>{file.name}</b>
                  <small>{formatBytes(file.size)} · {new Date(file.createdAt).toLocaleTimeString()}</small>
                </div>
                <div className="vault-file-actions">
                  <button type="button" onClick={() => void downloadBlobRecord('received', file.id)}>Download</button>
                  <button
                    type="button"
                    disabled={file.savedToVault}
                    onClick={() => void sendRuntimeMessage({ type: 'SAVE_RECEIVED_TO_VAULT', fileId: file.id }).then(() => refreshBridgeFiles())}
                  >
                    {file.savedToVault ? 'In Vault' : 'Save to Vault'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void sendRuntimeMessage({ type: 'DELETE_RECEIVED_FILE', fileId: file.id }).then(() => refreshBridgeFiles())}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
            {!receivedFiles.length && (
              <p className="vault-muted" style={{ padding: '14px 16px', margin: 0 }}>
                No files received from your phone yet. Scan the QR code above to transfer photos or documents.
              </p>
            )}
          </div>

          <div className="vault-title vault-title--section"><div><p className="vault-eyebrow">DOCUMENTS</p><h2>Vault Documents (Binary IndexedDB)</h2></div></div>
          <div className="vault-card vault-learned">
            <label className="vault-import-label" style={{ padding: '14px 16px', margin: 0 }}>
              Add a document to Vault
              <input
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.webp"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (!file) return;
                  void saveVaultFileBlob({
                    name: file.name,
                    mimeType: file.type || 'application/octet-stream',
                    category: 'Document',
                    blob: file,
                  }).then(async () => {
                    setDocuments(await listVaultFilesMeta());
                    await sendRuntimeMessage({ type: 'NOTIFY_FILES_CHANGED' });
                  });
                }}
              />
            </label>
            {documents.map((document) => (
              <div key={document.id} className="vault-file-row">
                <VaultThumbnail id={document.id} mimeType={document.mimeType} name={document.name} source="vault" />
                <div className="vault-file-info">
                  <b>{document.name}</b>
                  <small>{formatBytes(document.size)} · {document.category}</small>
                </div>
                <div className="vault-file-actions">
                  <button type="button" onClick={() => void downloadBlobRecord('vault', document.id)}>Download</button>
                  <button
                    type="button"
                    onClick={() => void deleteVaultFile(document.id).then(async () => {
                      setDocuments((current) => current.filter((item) => item.id !== document.id));
                      await sendRuntimeMessage({ type: 'NOTIFY_FILES_CHANGED' });
                    })}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="vault-title vault-title--section"><div><p className="vault-eyebrow">LEARNED FIELDS</p><h2>Progressive memory</h2></div></div>
          <div className="vault-card vault-learned">
            {graph.learnedFields.filter((item) => item.personaId === persona.id).map((item) => <div key={item.id}><b>{item.label}</b><span>{item.value}</span><small>{item.source}</small></div>)}
            {!graph.learnedFields.some((item) => item.personaId === persona.id) && <p className="vault-muted" style={{ padding: '14px 16px', margin: 0 }}>Fields you save from the Silent Learner will appear here.</p>}
          </div>

          <div className="vault-title vault-title--section"><div><p className="vault-eyebrow">AI ENGINE &amp; SMART IMPORT</p><h2>Private by default</h2></div></div>
          <div className="vault-card vault-ai-card">
            <div className="vault-ai-grid">
              <label>Provider<select value={aiConfig.provider} onChange={(event) => updateAiConfig({ provider: event.currentTarget.value as AiConfig['provider'] })}><option value="local">Smart Local Synthesizer</option><option value="gemini">Live Gemini</option><option value="groq">Live Groq</option></select></label>
              <label>Model<input value={aiConfig.model} onChange={(event) => updateAiConfig({ model: event.currentTarget.value })} placeholder="gemini-2.0-flash" /></label>
              <label className="vault-ai-key">API key<input type="password" value={aiConfig.apiKey} onChange={(event) => updateAiConfig({ apiKey: event.currentTarget.value })} placeholder="Optional; stored locally" /></label>
            </div>
            <p className="vault-muted">Only safe professional context is sent to a live provider. Passwords, government IDs, and raw financial numbers stay local.</p>
            <label className="vault-import-label">Paste resume or profile text<textarea value={resumeText} onChange={(event) => setResumeText(event.currentTarget.value)} placeholder="Paste text to extract name, bio, email, and phone…" /></label>
            <div className="vault-import-actions"><button onClick={importResume} disabled={!resumeText.trim()}>Parse into this persona</button><span>{importStatus}</span></div>
          </div>
        </section>
      </div>
    </main>
  );
}
