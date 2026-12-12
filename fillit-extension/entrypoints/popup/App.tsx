import { useEffect, useRef, useState } from 'react';
import type { BridgeConfig, BridgeSessionState, KnowledgeGraph, ReceivedFileMeta } from '../../core/types';
import {
  getBridgeConfig,
  getGraphSnapshot,
  sendGraphMessage,
  sendRuntimeMessage,
  subscribeToBridgeStorage,
  subscribeToGraph,
} from '../../core/storageBridge';
import { getReceivedFileRecord, listReceivedFilesMeta } from '../../core/binaryStore';
import './App.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusLabel(state: BridgeSessionState | null): string {
  if (!state) return 'Idle';
  if (state.lastError) return state.lastError;
  if (state.connectionState === 'receiving') {
    return `Receiving ${state.activeFileName || 'file'} (${state.transferProgress}%)`;
  }
  if (state.peerConnected || state.connectionState === 'peer_connected') {
    return 'Phone connected · E2EE ready';
  }
  if (state.connectionState === 'waiting') return 'Waiting for phone scan…';
  if (state.connectionState === 'reconnecting') return 'Reconnecting…';
  if (state.connectionState === 'connecting') return 'Connecting to relay…';
  return 'Ready to pair phone';
}

function ReceivedThumbnail({ file }: { file: ReceivedFileMeta }) {
  const [url, setUrl] = useState<string>('');
  const isImage = file.mimeType.startsWith('image/');

  useEffect(() => {
    if (!isImage) return;
    let objectUrl = '';
    let active = true;
    void getReceivedFileRecord(file.id).then((rec) => {
      if (!active || !rec) return;
      objectUrl = URL.createObjectURL(rec.blob);
      setUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.id, isImage]);

  if (isImage && url) {
    return <img className="toolbar__thumb" src={url} alt={file.name} />;
  }
  const ext = file.name.split('.').pop()?.toUpperCase().slice(0, 4) || 'FILE';
  return <span className="toolbar__file-badge">{ext}</span>;
}

function App() {
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [profileError, setProfileError] = useState('');
  const [showQr, setShowQr] = useState(false);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [bridgeConfig, setBridgeConfigState] = useState<BridgeConfig | null>(null);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [copied, setCopied] = useState(false);
  const qrRef = useRef<HTMLCanvasElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    let active = true;
    void getGraphSnapshot().then((snapshot) => {
      if (active) setGraph(snapshot);
    });
    void Promise.all([
      listReceivedFilesMeta(),
      sendRuntimeMessage<BridgeSessionState>({ type: 'GET_BRIDGE_STATE' }),
      getBridgeConfig(),
    ]).then(([files, state, cfg]) => {
      if (!active) return;
      setReceivedFiles(files);
      if (state) setBridgeState(state);
      setBridgeConfigState(cfg);
    });
    const unsubGraph = subscribeToGraph((next) => {
      if (active) setGraph(next);
    });
    const unsubBridge = subscribeToBridgeStorage({
      onState: (state) => {
        if (active) setBridgeState(state);
      },
      onFilesChanged: () => {
        void listReceivedFilesMeta().then((files) => {
          if (active) setReceivedFiles(files);
        });
      },
      onConfig: (cfg) => {
        if (active) setBridgeConfigState(cfg);
      },
    });
    return () => {
      active = false;
      unsubGraph();
      unsubBridge();
    };
  }, []);

  useEffect(() => {
    if (!showQr) return;
    let active = true;
    void sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' }).then((state) => {
      if (active && state) setBridgeState(state);
    });
    return () => {
      active = false;
    };
  }, [showQr]);

  useEffect(() => {
    if (!showQr || !bridgeState?.bridgeUrl || !qrRef.current) return;
    let active = true;
    const canvas = qrRef.current;
    const url = bridgeState.bridgeUrl;
    void import('qrcode').then(({ default: QRCode }) => {
      if (!active) return;
      return QRCode.toCanvas(canvas, url, { width: 152, margin: 1 });
    });
    return () => {
      active = false;
    };
  }, [showQr, bridgeState?.bridgeUrl]);

  const openVault = () => {
    void browser.tabs.create({ url: browser.runtime.getURL('/vault.html') });
  };

  const activePersona = graph?.personas.find((persona) => persona.id === graph.activePersonaId) ?? graph?.personas[0];

  const selectProfile = (personaId: string) => {
    if (!graph || personaId === graph.activePersonaId) return;
    const nextGraph = { ...graph, activePersonaId: personaId, updatedAt: Date.now() };
    setGraph(nextGraph);
    setProfileError('');
    void sendGraphMessage({ type: 'UPDATE_GRAPH', graph: nextGraph }).then((res) => {
      if (!res) setProfileError('Could not save profile selection.');
    }).catch(() => {
      setProfileError('Could not save profile selection.');
    });
  };

  const downloadFile = async (meta: ReceivedFileMeta) => {
    const rec = await getReceivedFileRecord(meta.id);
    if (!rec) return;
    const url = URL.createObjectURL(rec.blob);
    try {
      if (typeof browser !== 'undefined' && browser.downloads?.download) {
        const safeName = rec.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || `fillit-file-${Date.now()}`;
        await browser.downloads.download({
          url,
          filename: safeName,
          saveAs: false,
        });
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
    } catch {
      // Fallback to anchor download below
    }
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = rec.name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const saveToVault = async (id: string) => {
    await sendRuntimeMessage({ type: 'SAVE_RECEIVED_TO_VAULT', fileId: id });
    setReceivedFiles(await listReceivedFilesMeta());
  };

  const deleteFile = async (id: string) => {
    await sendRuntimeMessage({ type: 'DELETE_RECEIVED_FILE', fileId: id });
    setReceivedFiles(await listReceivedFilesMeta());
  };

  const toggleAutoDownload = async (checked: boolean) => {
    const next = await sendRuntimeMessage<BridgeConfig>({
      type: 'SET_BRIDGE_CONFIG',
      bridgeConfig: { autoDownload: checked },
    });
    if (next) setBridgeConfigState(next);
  };

  const copyLink = async () => {
    if (!bridgeState?.bridgeUrl) return;
    try {
      await navigator.clipboard?.writeText(bridgeState.bridgeUrl);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Clipboard permission denied or unavailable.
    }
  };

  return (
    <main className="toolbar">
      <header className="toolbar__header">
        <div>
          <h1>FillIt</h1>
          <p>Autofill &amp; Phone Bridge</p>
        </div>
        <span className="toolbar__status"><i /> Local</span>
      </header>

      <section className="toolbar__profile">
        <div className="toolbar__section-heading">
          <span className="toolbar__eyebrow">ACTIVE PROFILE</span>
          <span className="toolbar__local-badge">Stored locally</span>
        </div>
        <label className="toolbar__select-wrap">
          <span className="sr-only">Choose a local profile</span>
          <select
            aria-label="Choose a local profile"
            value={activePersona?.id ?? ''}
            onChange={(event) => selectProfile(event.currentTarget.value)}
            disabled={!graph?.personas.length}
          >
            {!graph?.personas.length && <option value="">No profiles yet</option>}
            {graph?.personas.map((persona) => (
              <option value={persona.id} key={persona.id}>{persona.name}</option>
            ))}
          </select>
          <span className="toolbar__chevron" aria-hidden="true">⌄</span>
        </label>
        <p className="toolbar__profile-detail">
          {activePersona?.headline ?? 'Create a profile in the Knowledge Vault'}
        </p>
        {profileError && <p className="toolbar__error" role="alert">{profileError}</p>}
      </section>

      <section className="toolbar__card">
        <div className="toolbar__section-heading">
          <span className="toolbar__eyebrow">RECEIVE FROM PHONE</span>
          <span className="toolbar__mode-pill">
            {bridgeState?.transportMode === 'lan' ? 'Same Wi-Fi' : 'Setup'}
          </span>
        </div>

        <div className="toolbar__bridge-row">
          <button
            type="button"
            className="toolbar__primary-btn"
            onClick={() => setShowQr((v) => !v)}
          >
            {showQr ? 'Hide QR Code' : 'Receive from Phone (QR)'}
          </button>
          {showQr && (
            <button
              type="button"
              className="toolbar__ghost-btn"
              title="New QR Session"
              onClick={() => void sendRuntimeMessage<BridgeSessionState>({ type: 'RESET_BRIDGE_SESSION' }).then((s) => s && setBridgeState(s))}
            >
              ↻
            </button>
          )}
        </div>

        {showQr && (
          <div className="toolbar__qr-box">
            {bridgeState?.bridgeUrl ? (
              <>
                <canvas ref={qrRef} />
                <p className="toolbar__qr-status">{statusLabel(bridgeState)}</p>
                <div className="toolbar__qr-actions">
                  <button type="button" className="toolbar__ghost-btn" onClick={() => void copyLink()}>
                    {copied ? 'Copied!' : 'Copy link'}
                  </button>
                  <button type="button" className="toolbar__ghost-btn" onClick={openVault}>
                    Relay settings
                  </button>
                </div>
              </>
            ) : (
              <div className="toolbar__qr-empty">
                <p>{bridgeState?.lastError || 'Run npm run relay (or npm run dev) and connect both devices to the same Wi-Fi.'}</p>
                <button type="button" className="toolbar__ghost-btn" onClick={openVault}>
                  Open Bridge Settings
                </button>
              </div>
            )}
          </div>
        )}

        <label className="toolbar__toggle">
          <span>Auto-download incoming files</span>
          <input
            type="checkbox"
            checked={Boolean(bridgeConfig?.autoDownload)}
            onChange={(e) => void toggleAutoDownload(e.currentTarget.checked)}
          />
        </label>

        {receivedFiles.length > 0 && (
          <div className="toolbar__received">
            <span className="toolbar__eyebrow">RECEIVED FILES ({receivedFiles.length})</span>
            <div className="toolbar__received-list">
              {receivedFiles.slice(0, 5).map((file) => (
                <div key={file.id} className="toolbar__received-item">
                  <ReceivedThumbnail file={file} />
                  <div className="toolbar__received-meta">
                    <strong title={file.name}>{file.name}</strong>
                    <small>{formatBytes(file.size)}{file.savedToVault ? ' · In Vault' : ''}</small>
                  </div>
                  <div className="toolbar__received-btns">
                    <button type="button" title="Save to Laptop" onClick={() => void downloadFile(file)}>↓</button>
                    <button
                      type="button"
                      title={file.savedToVault ? 'Saved to Vault' : 'Save to Vault'}
                      disabled={file.savedToVault}
                      onClick={() => void saveToVault(file.id)}
                    >
                      {file.savedToVault ? '✓' : '+'}
                    </button>
                    <button type="button" title="Delete" onClick={() => void deleteFile(file.id)}>×</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <button type="button" className="toolbar__vault" onClick={openVault}>
        <span><strong>Knowledge Vault &amp; Bridge Settings</strong><small>Profiles, relay URL, and received queue</small></span>
        <b aria-hidden="true">→</b>
      </button>

      <footer className="toolbar__footer">
        <span>E2EE · key stays in QR fragment</span>
        <span className="toolbar__version">v0.2</span>
      </footer>
    </main>
  );
}

export default App;
