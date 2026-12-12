import { useEffect, useRef, useState } from 'react';
import type { BridgeConfig, BridgeSessionState, KnowledgeGraph, ReceivedFileMeta, VaultLockStatus } from '../../core/types';
import {
  getBridgeConfig,
  getGraphSnapshot,
  sendGraphMessage,
  sendRuntimeMessage,
  sendRuntimeMessageStrict,
  subscribeToBridgeStorage,
  subscribeToGraph,
  subscribeToVaultStatus,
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
  const [vaultStatus, setVaultStatus] = useState<VaultLockStatus>({ enabled: false, locked: false });
  const [pinInput, setPinInput] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [showQr, setShowQr] = useState(false);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [bridgeConfig, setBridgeConfigState] = useState<BridgeConfig | null>(null);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [copied, setCopied] = useState(false);
  const [previewFile, setPreviewFile] = useState<{ meta: ReceivedFileMeta; url: string } | null>(null);
  const [previewError, setPreviewError] = useState('');
  const qrRef = useRef<HTMLCanvasElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    const url = previewFile?.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [previewFile?.url]);

  useEffect(() => {
    if (!previewFile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreviewFile(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewFile]);

  useEffect(() => {
    let active = true;
    const loadUnlocked = () => {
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
    };

    void sendRuntimeMessage<VaultLockStatus>({ type: 'GET_VAULT_STATUS' }).then((status) => {
      if (!active) return;
      if (status) setVaultStatus(status);
      if (!status?.locked) loadUnlocked();
    });

    const unsubGraph = subscribeToGraph((next) => {
      if (active) setGraph(next);
    });
    const unsubVault = subscribeToVaultStatus((status) => {
      if (!active) return;
      setVaultStatus(status);
      if (status.locked) {
        setGraph(null);
        setReceivedFiles([]);
        setShowQr(false);
        setPreviewFile(null);
      } else {
        loadUnlocked();
      }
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
      unsubVault();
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
      return QRCode.toCanvas(canvas, url, {
        width: 152,
        margin: 1,
        color: { dark: '#111827', light: '#ffffff' },
      });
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
    if (previewFile?.meta.id === id) setPreviewFile(null);
    setReceivedFiles(await listReceivedFilesMeta());
  };

  const openPreview = async (file: ReceivedFileMeta) => {
    setPreviewError('');
    const rec = await getReceivedFileRecord(file.id);
    if (!rec) {
      setPreviewError('Could not load file for preview.');
      return;
    }
    const url = URL.createObjectURL(rec.blob);
    setPreviewFile({ meta: file, url });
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

  const unlockPopup = async () => {
    if (!pinInput.trim()) {
      setUnlockError('Enter your Vault PIN or passphrase.');
      return;
    }
    setUnlockBusy(true);
    setUnlockError('');
    try {
      const next = await sendRuntimeMessageStrict<VaultLockStatus>({
        type: 'UNLOCK_VAULT',
        passphrase: pinInput,
      });
      setVaultStatus(next);
      setPinInput('');
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Incorrect Vault PIN or passphrase.');
    } finally {
      setUnlockBusy(false);
    }
  };

  if (vaultStatus.locked) {
    return (
      <main className="toolbar">
        <header className="toolbar__header">
          <div>
            <h1>FillIt</h1>
            <p>Vault locked</p>
          </div>
          <span className="toolbar__status toolbar__status--locked"><i /> Locked</span>
        </header>

        <section className="toolbar__profile">
          <div className="toolbar__section-heading">
            <span className="toolbar__eyebrow">AES-256-GCM ENCRYPTED</span>
            <span className="toolbar__local-badge">RAM session</span>
          </div>
          <p className="toolbar__profile-detail" style={{ marginTop: 8 }}>
            Enter your master PIN or passphrase to decrypt your profiles and documents for this browser session.
          </p>
          <form
            className="toolbar__unlock-form"
            onSubmit={(e) => {
              e.preventDefault();
              void unlockPopup();
            }}
          >
            <input
              type="password"
              aria-label="Vault PIN or passphrase"
              placeholder="Master PIN or passphrase"
              value={pinInput}
              onChange={(e) => setPinInput(e.currentTarget.value)}
              autoFocus
            />
            <button type="submit" className="toolbar__primary-btn" disabled={unlockBusy}>
              {unlockBusy ? 'Unlocking…' : 'Unlock'}
            </button>
          </form>
          {unlockError && <p className="toolbar__error" role="alert">{unlockError}</p>}
        </section>

        <footer className="toolbar__footer">
          <span>Session key clears on browser restart</span>
          <span className="toolbar__version">v0.3</span>
        </footer>
      </main>
    );
  }

  return (
    <main className="toolbar">
      <header className="toolbar__header">
        <div>
          <h1>FillIt</h1>
          <p>Autofill &amp; Phone Bridge</p>
        </div>
        <div className="toolbar__header-right">
          {vaultStatus.enabled && (
            <button
              type="button"
              className="toolbar__ghost-btn"
              title="Lock Vault now"
              onClick={() => void sendRuntimeMessage<VaultLockStatus>({ type: 'LOCK_VAULT' }).then((s) => s && setVaultStatus(s))}
            >
              Lock
            </button>
          )}
          <span className="toolbar__status"><i /> {vaultStatus.enabled ? 'Encrypted' : 'Local'}</span>
        </div>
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
                <div className="toolbar__qr-frame">
                  <canvas ref={qrRef} />
                </div>
                <p className="toolbar__qr-status">{statusLabel(bridgeState)}</p>
                <div className="toolbar__qr-actions">
                  <button type="button" className="toolbar__ghost-btn" onClick={() => void copyLink()}>
                    {copied ? 'Copied!' : 'Copy link'}
                  </button>
                </div>
              </>
            ) : (
              <div className="toolbar__qr-empty">
                <p>{bridgeState?.lastError || 'Run npm run relay (or npm run dev) and connect both devices to the same Wi-Fi.'}</p>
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

        {previewError && <p className="toolbar__error" role="alert">{previewError}</p>}

        {receivedFiles.length > 0 && (
          <div className="toolbar__received">
            <span className="toolbar__eyebrow">RECEIVED FILES ({receivedFiles.length})</span>
            <div className="toolbar__received-list">
              {receivedFiles.slice(0, 5).map((file) => (
                <div key={file.id} className="toolbar__received-item">
                  <button
                    type="button"
                    className="toolbar__thumb-btn"
                    title="Preview file"
                    aria-label={`Preview ${file.name}`}
                    onClick={() => void openPreview(file)}
                  >
                    <ReceivedThumbnail file={file} />
                  </button>
                  <div className="toolbar__received-meta">
                    <strong title={file.name}>{file.name}</strong>
                    <small>{formatBytes(file.size)}{file.savedToVault ? ' · In Vault' : ''}</small>
                  </div>
                  <div className="toolbar__received-btns">
                    <button
                      type="button"
                      title="Preview"
                      aria-label={`Preview ${file.name}`}
                      onClick={() => void openPreview(file)}
                    >
                      👁
                    </button>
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
        <span><strong>Knowledge Vault</strong><small>Profiles, stored files, and security</small></span>
        <b aria-hidden="true">→</b>
      </button>

      <footer className="toolbar__footer">
        <span>Same Wi-Fi · E2EE</span>
        <span className="toolbar__version">v0.3</span>
      </footer>

      {previewFile && (
        <div
          className="toolbar__preview-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${previewFile.meta.name}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewFile(null);
          }}
        >
          <div className="toolbar__preview-sheet">
            <div className="toolbar__preview-head">
              <div className="toolbar__preview-title">
                <strong title={previewFile.meta.name}>{previewFile.meta.name}</strong>
                <small>{formatBytes(previewFile.meta.size)} · {previewFile.meta.mimeType || 'File'}</small>
              </div>
              <button
                type="button"
                className="toolbar__ghost-btn"
                onClick={() => setPreviewFile(null)}
              >
                Close
              </button>
            </div>
            <div className="toolbar__preview-stage">
              {previewFile.meta.mimeType.startsWith('image/') ? (
                <img src={previewFile.url} alt={previewFile.meta.name} />
              ) : previewFile.meta.mimeType === 'application/pdf' ? (
                <iframe src={previewFile.url} title={previewFile.meta.name} />
              ) : (
                <div className="toolbar__preview-fallback">
                  <span>{previewFile.meta.name.split('.').pop()?.toUpperCase().slice(0, 5) || 'FILE'}</span>
                  <p>Inline preview is available for images and PDFs.</p>
                </div>
              )}
            </div>
            <div className="toolbar__preview-actions">
              <button type="button" className="toolbar__primary-btn" onClick={() => void downloadFile(previewFile.meta)}>
                Download
              </button>
              <button
                type="button"
                className="toolbar__ghost-btn"
                disabled={previewFile.meta.savedToVault}
                onClick={() => {
                  void saveToVault(previewFile.meta.id).then(() => {
                    setPreviewFile((prev) => prev ? { ...prev, meta: { ...prev.meta, savedToVault: true } } : null);
                  });
                }}
              >
                {previewFile.meta.savedToVault ? 'In Vault' : 'Save to Vault'}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

export default App;
