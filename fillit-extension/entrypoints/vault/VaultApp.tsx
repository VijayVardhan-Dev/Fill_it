import { useEffect, useRef, useState } from 'react';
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
import {
  getAiConfig,
  getBridgeConfig,
  getGraphSnapshot,
  sendGraphMessage,
  sendRuntimeMessage,
  sendRuntimeMessageStrict,
  setAiConfig,
  subscribeToBridgeStorage,
  subscribeToGraph,
  subscribeToVaultStatus,
} from '../../core/storageBridge';
import type {
  AiConfig,
  BridgeConfig,
  BridgeSessionState,
  EncryptedBackupFile,
  KnowledgeGraph,
  Persona,
  ProjectItem,
  ReceivedFileMeta,
  VaultFileMeta,
  VaultLockStatus,
} from '../../core/types';

type VaultNavKey = 'profile' | 'bridge' | 'documents' | 'memory' | 'ai' | 'security' | 'projects';

interface PreviewTarget {
  source: 'received' | 'vault';
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

const emptyPersona = (): Persona => ({
  id: createUuid(),
  name: 'New Persona',
  headline: 'Custom profile',
  profile: {
    fullName: '', firstName: '', lastName: '', email: '', phone: '', phoneE164: '', phoneNational: '',
    city: '', state: '', country: '', streetAddress: '', company: '', jobTitle: '', website: '',
    github: '', linkedin: '', portfolio: '', degree: '', school: '', cgpa: '', graduationDate: '',
    startDate: '', dateOfBirth: '', yearsExperience: '', bio: '',
  },
});

const emptyProject = (): ProjectItem => ({
  id: createUuid(),
  name: 'New Project',
  role: '',
  description: '',
  url: '',
  technologies: [],
  startDate: '',
  endDate: '',
});

const IDENTITY_FIELDS: Array<{ key: keyof Persona['profile']; label: string }> = [
  { key: 'fullName', label: 'Full Name' },
  { key: 'email', label: 'Email' },
  { key: 'phone', label: 'Phone' },
  { key: 'website', label: 'Website' },
  { key: 'company', label: 'Company' },
  { key: 'jobTitle', label: 'Job Title' },
  { key: 'city', label: 'City' },
  { key: 'country', label: 'Country' },
  { key: 'degree', label: 'Degree' },
  { key: 'school', label: 'School' },
  { key: 'cgpa', label: 'CGPA / GPA' },
  { key: 'github', label: 'GitHub' },
  { key: 'linkedin', label: 'LinkedIn' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function VaultThumbnail({
  id,
  mimeType,
  name,
  source,
  onClick,
}: {
  id: string;
  mimeType: string;
  name: string;
  source: 'received' | 'vault';
  onClick(): void;
}) {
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

  return (
    <button
      type="button"
      className="vault-thumb-btn"
      onClick={onClick}
      title={`Preview ${name}`}
      aria-label={`Preview ${name}`}
    >
      {isImage && url ? (
        <img className="vault-thumb" src={url} alt={name} />
      ) : (
        <span className="vault-file-badge">{name.split('.').pop()?.toUpperCase().slice(0, 4) || 'FILE'}</span>
      )}
    </button>
  );
}

function FilePreviewModal({
  target,
  onClose,
  onDownload,
}: {
  target: PreviewTarget | null;
  onClose(): void;
  onDownload(): void;
}) {
  const [blobUrl, setBlobUrl] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!target) {
      setBlobUrl('');
      return;
    }
    let active = true;
    let createdUrl = '';
    setLoading(true);
    setBlobUrl('');

    const loader = target.source === 'received' ? getReceivedFileRecord(target.id) : getVaultFileRecord(target.id);
    void loader.then((rec) => {
      if (!active || !rec) return;
      createdUrl = URL.createObjectURL(rec.blob);
      setBlobUrl(createdUrl);
    }).finally(() => {
      if (active) setLoading(false);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKey);
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [target, onClose]);

  if (!target) return null;
  const isImage = target.mimeType.startsWith('image/');
  const isPdf = target.mimeType === 'application/pdf' || target.name.toLowerCase().endsWith('.pdf');

  return (
    <div className="vault-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="vault-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Preview ${target.name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="vault-modal__header">
          <div className="vault-modal__meta">
            <strong>{target.name}</strong>
            <small>{formatBytes(target.size)} · {target.mimeType || 'Document'}</small>
          </div>
          <div className="vault-modal__actions">
            <button type="button" className="vault-pill-secondary" onClick={onDownload}>
              Download
            </button>
            <button type="button" className="vault-pill-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </header>
        <div className="vault-modal__body">
          {loading && <p className="vault-muted">Loading preview…</p>}
          {!loading && blobUrl && isImage && (
            <img className="vault-modal__img" src={blobUrl} alt={target.name} />
          )}
          {!loading && blobUrl && !isImage && isPdf && (
            <iframe className="vault-modal__pdf" src={blobUrl} title={target.name} />
          )}
          {!loading && (!blobUrl || (!isImage && !isPdf)) && (
            <div className="vault-modal__fallback">
              <p>Preview is unavailable for this file format.</p>
              <button type="button" className="vault-pill-primary" onClick={onDownload}>
                Download {target.name}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function VaultApp() {
  const [activeNav, setActiveNav] = useState<VaultNavKey>('profile');
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [saved, setSaved] = useState(true);
  const [aiConfig, setAiConfigState] = useState<AiConfig>({ provider: 'local', apiKey: '', model: 'gemini-2.0-flash' });
  const [resumeText, setResumeText] = useState('');
  const [importStatus, setImportStatus] = useState('');

  const [documents, setDocuments] = useState<VaultFileMeta[]>([]);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [bridgeConfig, setBridgeConfigState] = useState<BridgeConfig>({
    lanRelayUrl: '',
    autoDownload: false,
  });
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);

  const [vaultStatus, setVaultStatus] = useState<VaultLockStatus>({ enabled: false, locked: false });
  const [unlockPin, setUnlockPin] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [disablePin, setDisablePin] = useState('');
  const [securityStatus, setSecurityStatus] = useState('');
  const [securityError, setSecurityError] = useState('');
  const [backupPassword, setBackupPassword] = useState('');
  const [importBackupPassword, setImportBackupPassword] = useState('');
  const [pendingBackupFile, setPendingBackupFile] = useState<EncryptedBackupFile | null>(null);
  const [pendingBackupName, setPendingBackupName] = useState('');
  const [backupStatus, setBackupStatus] = useState('');
  const [backupError, setBackupError] = useState('');

  const qrRef = useRef<HTMLCanvasElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const refreshBridgeFiles = async () => {
    const [docs, rec] = await Promise.all([listVaultFilesMeta(), listReceivedFilesMeta()]);
    setDocuments(docs);
    setReceivedFiles(rec);
  };

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    let active = true;
    const loadUnlocked = () => {
      void getGraphSnapshot().then((snapshot) => {
        if (active && snapshot) {
          setGraph(snapshot);
          setSelectedId((current) => current || snapshot.activePersonaId);
        }
      });
      void getAiConfig().then((cfg) => {
        if (active) setAiConfigState(cfg);
      });
      void ensureVaultSeeded().then((docs) => {
        if (active) setDocuments(docs);
      });
      void listReceivedFilesMeta().then((rec) => {
        if (active) setReceivedFiles(rec);
      });
      void getBridgeConfig().then((cfg) => {
        if (active) setBridgeConfigState(cfg);
      });
      void sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' }).then((state) => {
        if (active && state) setBridgeState(state);
      });
    };

    void sendRuntimeMessage<VaultLockStatus>({ type: 'GET_VAULT_STATUS' }).then((status) => {
      if (!active) return;
      if (status) setVaultStatus(status);
      if (!status?.locked) loadUnlocked();
    });

    const unsubGraph = subscribeToGraph((snapshot) => {
      if (!active) return;
      if (!snapshot) {
        setGraph(null);
        return;
      }
      setGraph(snapshot);
      setSelectedId((current) => current || snapshot.activePersonaId);
    });
    const unsubVault = subscribeToVaultStatus((status) => {
      if (!active) return;
      setVaultStatus(status);
      if (status.locked) {
        setGraph(null);
        setDocuments([]);
        setReceivedFiles([]);
        setPreviewTarget(null);
      } else {
        loadUnlocked();
      }
    });
    const unsubBridge = subscribeToBridgeStorage({
      onState: (state) => {
        if (active) setBridgeState(state);
      },
      onFilesChanged: () => {
        if (active) void refreshBridgeFiles();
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

  const isUnlockedGraphReady = !vaultStatus.locked && Boolean(graph);

  useEffect(() => {
    if (!isUnlockedGraphReady || !bridgeState?.bridgeUrl || !qrRef.current) return;
    let active = true;
    const canvas = qrRef.current;
    const url = bridgeState.bridgeUrl;
    void import('qrcode').then(({ default: QRCode }) => {
      if (!active || !canvas.isConnected) return;
      return QRCode.toCanvas(canvas, url, {
        width: 140,
        margin: 1,
        color: { dark: '#0a0a0c', light: '#ffffff' },
      });
    });
    return () => {
      active = false;
    };
  }, [isUnlockedGraphReady, bridgeState?.bridgeUrl]);

  const jumpToCard = (key: VaultNavKey, elementId: string) => {
    setActiveNav(key);
    document.getElementById(elementId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleUnlockVault = async () => {
    if (!unlockPin.trim()) {
      setUnlockError('Enter your Vault PIN or passphrase.');
      return;
    }
    setUnlockError('');
    try {
      const status = await sendRuntimeMessageStrict<VaultLockStatus>({
        type: 'UNLOCK_VAULT',
        passphrase: unlockPin,
      });
      setVaultStatus(status);
      setUnlockPin('');
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Incorrect Vault PIN or passphrase.');
    }
  };

  if (vaultStatus.locked) {
    return (
      <main className="vault vault-locked-screen">
        <div className="vault-bento-card vault-locked-card">
          <div className="vault-locked-head">
            <strong>FillIt</strong>
            <small>Knowledge Vault · Locked</small>
          </div>
          <p className="vault-muted">
            Your profiles, API keys, and stored documents are encrypted at rest with AES-256-GCM. Enter your master PIN or passphrase to unlock them for this browser session.
          </p>
          <form
            className="vault-unlock-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleUnlockVault();
            }}
          >
            <input
              type="password"
              aria-label="Master PIN or passphrase"
              placeholder="Master PIN or passphrase"
              value={unlockPin}
              onChange={(e) => setUnlockPin(e.currentTarget.value)}
              autoFocus
            />
            <button type="submit" className="vault-pill-primary vault-pill-primary--full">Unlock Vault</button>
          </form>
          {unlockError && <p className="vault-error-text" role="alert">{unlockError}</p>}
          <p className="vault-muted" style={{ marginTop: 12, marginBottom: 0 }}>
            The session key stays in RAM (chrome.storage.session) and clears automatically when the browser closes.
          </p>
        </div>
      </main>
    );
  }

  if (!graph) return <main className="vault-loading">Loading Knowledge Vault…</main>;
  const persona = graph.personas.find((item) => item.id === selectedId) ?? graph.personas[0]!;
  const personaLearned = graph.learnedFields.filter((item) => item.personaId === persona.id);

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
    void sendGraphMessage({ type: 'UPDATE_GRAPH', graph: snapshot }).then((res) => {
      if (res) setSaved(true);
    });
  };

  const addPersona = () => {
    const next = emptyPersona();
    setGraph({ ...graph, updatedAt: Date.now(), personas: [...graph.personas, next], activePersonaId: next.id });
    setSelectedId(next.id);
    setSaved(false);
    jumpToCard('profile', 'vault-identity');
  };

  const addProject = () => {
    setGraph({
      ...graph,
      updatedAt: Date.now(),
      projects: [...graph.projects, emptyProject()],
    });
    setSaved(false);
  };

  const updateProject = (id: string, patch: Partial<ProjectItem>) => {
    setGraph({
      ...graph,
      updatedAt: Date.now(),
      projects: graph.projects.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
    setSaved(false);
  };

  const removeProject = (id: string) => {
    setGraph({
      ...graph,
      updatedAt: Date.now(),
      projects: graph.projects.filter((p) => p.id !== id),
    });
    setSaved(false);
  };

  const removeLearnedField = (id: string) => {
    const nextGraph = {
      ...graph,
      updatedAt: Date.now(),
      isUserModified: true,
      learnedFields: graph.learnedFields.filter((item) => item.id !== id),
    };
    setGraph(nextGraph);
    void sendGraphMessage({ type: 'UPDATE_GRAPH', graph: nextGraph }).then((res) => {
      if (res) setSaved(true);
    });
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
      setSaved(false);
      setImportStatus('Profile fields staged. Click Save changes to commit.');
    }).catch(() => setImportStatus('Could not parse that text.'));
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

  const handleRemoveVaultFile = async (id: string) => {
    await deleteVaultFile(id);
    setDocuments(await listVaultFilesMeta());
    if (previewTarget?.source === 'vault' && previewTarget.id === id) setPreviewTarget(null);
    await sendRuntimeMessage({ type: 'NOTIFY_FILES_CHANGED' });
  };

  const handleDeleteReceivedFile = async (id: string) => {
    await sendRuntimeMessage({ type: 'DELETE_RECEIVED_FILE', fileId: id });
    if (previewTarget?.source === 'received' && previewTarget.id === id) setPreviewTarget(null);
    await refreshBridgeFiles();
  };

  const handleEnableLock = async () => {
    setSecurityStatus('');
    setSecurityError('');
    if (newPin.trim().length < 4) {
      setSecurityError('Use at least 4 characters for your Vault PIN or passphrase.');
      return;
    }
    if (newPin !== confirmPin) {
      setSecurityError('PINs do not match.');
      return;
    }
    try {
      const next = await sendRuntimeMessageStrict<VaultLockStatus>({
        type: 'ENABLE_VAULT_LOCK',
        passphrase: newPin,
      });
      setVaultStatus(next);
      setNewPin('');
      setConfirmPin('');
      setSecurityStatus('Vault encrypted at rest (AES-256-GCM).');
    } catch (err) {
      setSecurityError(err instanceof Error ? err.message : 'Could not enable Vault encryption.');
    }
  };

  const handleDisableLock = async () => {
    setSecurityStatus('');
    setSecurityError('');
    if (!disablePin) {
      setSecurityError('Enter your current PIN or passphrase to disable encryption.');
      return;
    }
    try {
      const next = await sendRuntimeMessageStrict<VaultLockStatus>({
        type: 'DISABLE_VAULT_LOCK',
        passphrase: disablePin,
      });
      setVaultStatus(next);
      setDisablePin('');
      setSecurityStatus('Vault lock disabled.');
    } catch (err) {
      setSecurityError(err instanceof Error ? err.message : 'Incorrect PIN or passphrase.');
    }
  };

  const handleExportBackup = async () => {
    setBackupStatus('');
    setBackupError('');
    if (backupPassword.length < 4) {
      setBackupError('Enter a backup password (at least 4 characters).');
      return;
    }
    try {
      const backup = await sendRuntimeMessageStrict<EncryptedBackupFile>({
        type: 'EXPORT_ENCRYPTED_BACKUP',
        passphrase: backupPassword,
      });
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fillit-backup-${new Date().toISOString().slice(0, 10)}.fillit`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setBackupPassword('');
      setBackupStatus('Encrypted .fillit backup downloaded.');
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : 'Could not export backup.');
    }
  };

  const handleImportBackup = async () => {
    setBackupStatus('');
    setBackupError('');
    if (!pendingBackupFile) {
      setBackupError('Choose a .fillit backup file first.');
      return;
    }
    if (!importBackupPassword) {
      setBackupError('Enter the password for this .fillit backup.');
      return;
    }
    try {
      const res = await sendRuntimeMessageStrict<{ importedDocs: number }>({
        type: 'IMPORT_ENCRYPTED_BACKUP',
        passphrase: importBackupPassword,
        backupFile: pendingBackupFile,
      });
      setImportBackupPassword('');
      setPendingBackupFile(null);
      setPendingBackupName('');
      const [snapshot, aiCfg] = await Promise.all([getGraphSnapshot(), getAiConfig()]);
      if (snapshot) {
        setGraph(snapshot);
        setSelectedId(snapshot.activePersonaId);
      }
      setAiConfigState(aiCfg);
      await refreshBridgeFiles();
      setBackupStatus(`Restored profile data and ${res.importedDocs} document(s).`);
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : 'Incorrect backup password or invalid file.');
    }
  };

  return (
    <main className="vault">
      <div className="vault-shell">
        <aside className="vault-sidebar">
          <div className="vault-sidebar-brand">
            <strong>FillIt</strong>
            <small>Knowledge Vault</small>
          </div>

          <p className="vault-eyebrow">PERSONAS</p>
          <div className="vault-persona-list">
            {graph.personas.map((item) => (
              <button
                type="button"
                className={item.id === persona.id ? 'vault-persona active' : 'vault-persona'}
                key={item.id}
                onClick={() => {
                  setSelectedId(item.id);
                  jumpToCard('profile', 'vault-identity');
                }}
              >
                <b>{item.name}</b>
                <small>{item.headline}</small>
              </button>
            ))}
            <button type="button" className="vault-add" onClick={addPersona}>
              + Add persona
            </button>
          </div>

          <p className="vault-eyebrow vault-eyebrow--spaced">VAULT</p>
          <nav className="vault-nav" aria-label="Vault sections">
            <button
              type="button"
              className={activeNav === 'profile' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('profile', 'vault-identity')}
            >
              <span>Profile</span>
            </button>
            <button
              type="button"
              className={activeNav === 'bridge' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('bridge', 'vault-bridge')}
            >
              <span>File Bridge</span>
              <small>{receivedFiles.length} from phone</small>
            </button>
            <button
              type="button"
              className={activeNav === 'documents' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('documents', 'vault-documents')}
            >
              <span>Documents</span>
              <small>{documents.length}</small>
            </button>
            <button
              type="button"
              className={activeNav === 'memory' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('memory', 'vault-memory')}
            >
              <span>Learned fields</span>
              <small>{personaLearned.length}</small>
            </button>
            <button
              type="button"
              className={activeNav === 'ai' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('ai', 'vault-ai')}
            >
              <span>AI &amp; Import</span>
            </button>
            <button
              type="button"
              className={activeNav === 'security' ? 'vault-nav-item active' : 'vault-nav-item'}
              onClick={() => jumpToCard('security', 'vault-security')}
            >
              <span>Security &amp; Backup</span>
              <small>{vaultStatus.enabled ? 'PIN' : 'Off'}</small>
            </button>
          </nav>

          <p className="vault-eyebrow vault-eyebrow--spaced">PROJECTS</p>
          <button
            type="button"
            className="vault-projects-summary"
            onClick={() => jumpToCard('projects', 'vault-projects')}
          >
            {graph.projects.length} {graph.projects.length === 1 ? 'project' : 'projects'} in your graph
          </button>
        </aside>

        <section className="vault-main">
          <header className="vault-page-header">
            <div>
              <h1>{persona.name} profile</h1>
              <p className="vault-header-sub">
                {vaultStatus.enabled ? 'Encrypted locally (AES-256-GCM)' : 'Indexed locally'}
              </p>
            </div>
            <div className="vault-header-actions">
              <span className="vault-sync">{saved ? 'Saved' : 'Local changes'}</span>
              {vaultStatus.enabled && (
                <button
                  type="button"
                  className="vault-pill-secondary"
                  onClick={() => void sendRuntimeMessage<VaultLockStatus>({ type: 'LOCK_VAULT' }).then((s) => s && setVaultStatus(s))}
                >
                  Lock Vault
                </button>
              )}
              <button type="button" className="vault-pill-primary" onClick={save}>
                Save changes
              </button>
            </div>
          </header>

          {/* Row 1: Full-width Identity */}
          <article id="vault-identity" className="vault-bento-card">
            <h2 className="vault-card-title">Identity</h2>
            <div className="vault-grid-3">
              <label>
                Display name
                <input value={persona.name} onChange={(e) => update({ name: e.currentTarget.value })} />
              </label>
              <label>
                Headline
                <input value={persona.headline} onChange={(e) => update({ headline: e.currentTarget.value })} />
              </label>
              {IDENTITY_FIELDS.map(({ key, label }) => (
                <label key={key}>
                  {label}
                  <input
                    value={persona.profile[key]}
                    onChange={(e) => update({ profile: { ...persona.profile, [key]: e.currentTarget.value } })}
                  />
                </label>
              ))}
              <label className="vault-span-full">
                Bio
                <input
                  value={persona.profile.bio}
                  onChange={(e) => update({ profile: { ...persona.profile, bio: e.currentTarget.value } })}
                />
              </label>
            </div>
          </article>

          {/* Row 2: File Bridge & Documents */}
          <div className="vault-bento-row">
            <article id="vault-bridge" className="vault-bento-card">
              <div className="vault-card-head">
                <h2 className="vault-card-title">File Bridge</h2>
                <span className="vault-card-meta">Same Wi-Fi LAN</span>
              </div>

              <div className="vault-bridge-layout">
                <div className="vault-bridge-qr-box">
                  {bridgeState?.bridgeUrl ? (
                    <div className="vault-qr-frame">
                      <canvas ref={qrRef} className="vault-qr-canvas" aria-label="Same-Wi-Fi file bridge QR code" />
                    </div>
                  ) : (
                    <div className="vault-qr-placeholder">
                      Run npm run relay or npm run dev
                    </div>
                  )}
                </div>

                <div className="vault-bridge-controls">
                  <p className="vault-status-line" role="status">
                    <span className={`vault-dot ${bridgeState?.peerConnected ? 'vault-dot--live' : ''}`} aria-hidden="true" />
                    <span>
                      {bridgeState?.lastError
                        ? bridgeState.lastError
                        : bridgeState?.connectionState === 'receiving'
                          ? `Receiving ${bridgeState.activeFileName} (${bridgeState.transferProgress}%)`
                          : bridgeState?.peerConnected
                            ? 'Phone connected · ready'
                            : 'Waiting for phone scan…'}
                    </span>
                  </p>

                  <label className="vault-checkbox-inline">
                    <input
                      type="checkbox"
                      checked={bridgeConfig.autoDownload}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        void sendRuntimeMessage<BridgeConfig>({
                          type: 'SET_BRIDGE_CONFIG',
                          bridgeConfig: { autoDownload: checked },
                        }).then((next) => next && setBridgeConfigState(next));
                      }}
                    />
                    <span>Auto-download incoming files</span>
                  </label>

                  <div className="vault-bridge-btns">
                    <button
                      type="button"
                      className="vault-pill-secondary"
                      onClick={() => void sendRuntimeMessage<BridgeSessionState>({ type: 'RESET_BRIDGE_SESSION' }).then((s) => s && setBridgeState(s))}
                    >
                      New QR Session
                    </button>
                    {bridgeState?.bridgeUrl && (
                      <button
                        type="button"
                        className="vault-pill-secondary"
                        onClick={() => {
                          void navigator.clipboard?.writeText(bridgeState.bridgeUrl).then(() => {
                            setCopiedUrl(true);
                            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                            copyTimerRef.current = window.setTimeout(() => {
                              copyTimerRef.current = null;
                              setCopiedUrl(false);
                            }, 1500);
                          }).catch(() => {});
                        }}
                      >
                        {copiedUrl ? 'Copied Link' : 'Copy Phone Link'}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <p className="vault-bridge-hint">Scan QR from phone on the same Wi-Fi network</p>

              <div className="vault-sublist">
                <h3>Received from Phone</h3>
                {!receivedFiles.length ? (
                  <p className="vault-empty-note">No files received from your phone yet.</p>
                ) : (
                  <div className="vault-rows">
                    {receivedFiles.map((file) => (
                      <div key={file.id} className="vault-file-row">
                        <VaultThumbnail
                          id={file.id}
                          mimeType={file.mimeType}
                          name={file.name}
                          source="received"
                          onClick={() => setPreviewTarget({ source: 'received', id: file.id, name: file.name, mimeType: file.mimeType, size: file.size })}
                        />
                        <div className="vault-file-info">
                          <b>{file.name}</b>
                          <small>{formatBytes(file.size)} · {new Date(file.createdAt).toLocaleTimeString()}</small>
                        </div>
                        <div className="vault-file-actions">
                          <button
                            type="button"
                            className="vault-pill-secondary vault-pill-secondary--sm"
                            onClick={() => setPreviewTarget({ source: 'received', id: file.id, name: file.name, mimeType: file.mimeType, size: file.size })}
                          >
                            Preview
                          </button>
                          <button
                            type="button"
                            className="vault-pill-secondary vault-pill-secondary--sm"
                            onClick={() => void downloadBlobRecord('received', file.id)}
                          >
                            Download
                          </button>
                          <button
                            type="button"
                            className="vault-pill-secondary vault-pill-secondary--sm"
                            disabled={file.savedToVault}
                            onClick={() => void sendRuntimeMessage({ type: 'SAVE_RECEIVED_TO_VAULT', fileId: file.id }).then(() => refreshBridgeFiles())}
                          >
                            {file.savedToVault ? 'In Vault' : 'Save'}
                          </button>
                          <button
                            type="button"
                            className="vault-pill-secondary vault-pill-secondary--sm"
                            onClick={() => void handleDeleteReceivedFile(file.id)}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </article>

            <article id="vault-documents" className="vault-bento-card">
              <div className="vault-card-head">
                <h2 className="vault-card-title">Documents</h2>
                <label className="vault-pill-secondary vault-upload-btn">
                  Add document
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.webp"
                    style={{ display: 'none' }}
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
              </div>
              <p className="vault-card-sub">Vault Documents (Binary IndexedDB)</p>

              <div className="vault-rows">
                {documents.map((doc) => (
                  <div key={doc.id} className="vault-file-row">
                    <VaultThumbnail
                      id={doc.id}
                      mimeType={doc.mimeType}
                      name={doc.name}
                      source="vault"
                      onClick={() => setPreviewTarget({ source: 'vault', id: doc.id, name: doc.name, mimeType: doc.mimeType, size: doc.size })}
                    />
                    <div className="vault-file-info">
                      <b>{doc.name}</b>
                      <small>{formatBytes(doc.size)} · {doc.category}</small>
                    </div>
                    <div className="vault-file-actions">
                      <button
                        type="button"
                        className="vault-pill-secondary vault-pill-secondary--sm"
                        onClick={() => setPreviewTarget({ source: 'vault', id: doc.id, name: doc.name, mimeType: doc.mimeType, size: doc.size })}
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        className="vault-pill-secondary vault-pill-secondary--sm"
                        onClick={() => void downloadBlobRecord('vault', doc.id)}
                      >
                        Download
                      </button>
                      <button
                        type="button"
                        className="vault-pill-secondary vault-pill-secondary--sm"
                        onClick={() => void handleRemoveVaultFile(doc.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
                {!documents.length && (
                  <p className="vault-empty-note">
                    No stored documents. Click “Add document” to store a resume, photo, or ID.
                  </p>
                )}
              </div>
            </article>
          </div>

          {/* Row 3: AI Engine & Progressive memory */}
          <div className="vault-bento-row vault-bento-row--top">
            <article id="vault-ai" className="vault-bento-card">
              <h2 className="vault-card-title">AI Engine &amp; Smart Import</h2>
              <div className="vault-stack-fields">
                <label>
                  Provider
                  <select value={aiConfig.provider} onChange={(e) => updateAiConfig({ provider: e.currentTarget.value as AiConfig['provider'] })}>
                    <option value="local">Smart Local Synthesizer</option>
                    <option value="gemini">Live Gemini</option>
                    <option value="groq">Live Groq</option>
                  </select>
                </label>
                <label>
                  Model
                  <input value={aiConfig.model} onChange={(e) => updateAiConfig({ model: e.currentTarget.value })} placeholder="gemini-2.0-flash" />
                </label>
                <label>
                  API key
                  <input type="password" value={aiConfig.apiKey} onChange={(e) => updateAiConfig({ apiKey: e.currentTarget.value })} placeholder="Optional; stored locally" />
                </label>
                <label>
                  Paste resume or profile text
                  <textarea
                    value={resumeText}
                    onChange={(e) => setResumeText(e.currentTarget.value)}
                    placeholder="Paste text to extract name, bio, email, and phone…"
                  />
                </label>
              </div>
              <p className="vault-muted-sm">
                Only safe professional context is sent to a live provider. Passwords, government IDs, and raw financial numbers stay local.
              </p>
              <button
                type="button"
                className="vault-pill-primary vault-pill-primary--full"
                onClick={importResume}
                disabled={!resumeText.trim()}
              >
                Parse into this persona
              </button>
              {importStatus && <p className="vault-feedback">{importStatus}</p>}
            </article>

            <article id="vault-memory" className="vault-bento-card">
              <div className="vault-card-head">
                <h2 className="vault-card-title">Progressive memory</h2>
                <span className="vault-card-meta">{personaLearned.length}</span>
              </div>
              {!personaLearned.length ? (
                <p className="vault-empty-note" style={{ marginTop: 8 }}>
                  Fields you save from the Silent Learner will appear here.
                </p>
              ) : (
                <div className="vault-rows" style={{ marginTop: 10 }}>
                  {personaLearned.map((item) => (
                    <div key={item.id} className="vault-learned-row">
                      <div className="vault-learned-text">
                        <b>{item.label}</b>
                        <span>{item.value}</span>
                      </div>
                      <button
                        type="button"
                        className="vault-pill-secondary vault-pill-secondary--sm"
                        onClick={() => removeLearnedField(item.id)}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </article>
          </div>

          {/* Row 4: Projects & Security / Backups */}
          <div className="vault-bento-row vault-bento-row--top">
            <article id="vault-projects" className="vault-bento-card">
              <div className="vault-card-head">
                <h2 className="vault-card-title">Projects</h2>
                <button type="button" className="vault-pill-secondary" onClick={addProject}>
                  Add project
                </button>
              </div>
              <p className="vault-card-sub">Used by the AI Co-Pilot when drafting application answers.</p>

              {!graph.projects.length ? (
                <p className="vault-empty-note">No projects added yet.</p>
              ) : (
                <div className="vault-project-list">
                  {graph.projects.map((project) => (
                    <div key={project.id} className="vault-project-item">
                      <div className="vault-project-grid">
                        <label>
                          Name
                          <input
                            value={project.name}
                            onChange={(e) => updateProject(project.id, { name: e.currentTarget.value })}
                          />
                        </label>
                        <label>
                          Role
                          <input
                            value={project.role}
                            onChange={(e) => updateProject(project.id, { role: e.currentTarget.value })}
                          />
                        </label>
                        <label className="vault-span-2">
                          Summary
                          <input
                            value={project.description}
                            onChange={(e) => updateProject(project.id, { description: e.currentTarget.value })}
                          />
                        </label>
                      </div>
                      <div className="vault-project-foot">
                        <input
                          className="vault-project-url"
                          placeholder="https://github.com/..."
                          value={project.url}
                          onChange={(e) => updateProject(project.id, { url: e.currentTarget.value })}
                        />
                        <button
                          type="button"
                          className="vault-pill-secondary vault-pill-secondary--sm"
                          onClick={() => removeProject(project.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </article>

            <article id="vault-security" className="vault-bento-card">
              <div className="vault-card-head">
                <h2 className="vault-card-title">Security &amp; Backup</h2>
                <span className="vault-card-meta">{vaultStatus.enabled ? 'AES-256-GCM' : 'Optional Lock'}</span>
              </div>

              {!vaultStatus.enabled ? (
                <div className="vault-stack-fields" style={{ marginTop: 12 }}>
                  <div className="vault-grid-2">
                    <label>
                      Master PIN / Passphrase
                      <input type="password" value={newPin} onChange={(e) => setNewPin(e.currentTarget.value)} placeholder="4+ chars" />
                    </label>
                    <label>
                      Confirm PIN
                      <input type="password" value={confirmPin} onChange={(e) => setConfirmPin(e.currentTarget.value)} placeholder="Re-enter PIN" />
                    </label>
                  </div>
                  <button type="button" className="vault-pill-primary" onClick={() => void handleEnableLock()}>
                    Enable AES-256-GCM Lock
                  </button>
                </div>
              ) : (
                <div className="vault-stack-fields" style={{ marginTop: 12 }}>
                  <label>
                    Verify PIN to Disable Lock
                    <input type="password" value={disablePin} onChange={(e) => setDisablePin(e.currentTarget.value)} placeholder="Current PIN or passphrase" />
                  </label>
                  <button type="button" className="vault-pill-secondary" onClick={() => void handleDisableLock()}>
                    Disable Encryption Lock
                  </button>
                </div>
              )}
              {securityStatus && <p className="vault-feedback">{securityStatus}</p>}
              {securityError && <p className="vault-error-text" role="alert">{securityError}</p>}

              <hr className="vault-divider" />

              <div className="vault-stack-fields">
                <div className="vault-grid-2-action">
                  <label>
                    Export Password (.fillit)
                    <input type="password" value={backupPassword} onChange={(e) => setBackupPassword(e.currentTarget.value)} placeholder="Backup password" />
                  </label>
                  <button type="button" className="vault-pill-primary" onClick={() => void handleExportBackup()}>
                    Export Backup
                  </button>
                </div>

                <div className="vault-grid-2">
                  <label>
                    Restore .fillit File
                    <input
                      type="file"
                      accept=".fillit,.json"
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        e.currentTarget.value = '';
                        if (!file) return;
                        setBackupError('');
                        setBackupStatus('');
                        void file.text().then((raw) => {
                          try {
                            setPendingBackupFile(JSON.parse(raw) as EncryptedBackupFile);
                            setPendingBackupName(file.name);
                          } catch {
                            setPendingBackupFile(null);
                            setPendingBackupName('');
                            setBackupError('Selected file is not valid JSON.');
                          }
                        });
                      }}
                    />
                  </label>
                  <label>
                    Backup Password {pendingBackupName ? `(${pendingBackupName})` : ''}
                    <input type="password" value={importBackupPassword} onChange={(e) => setImportBackupPassword(e.currentTarget.value)} placeholder="Enter password" />
                  </label>
                </div>
                <button type="button" className="vault-pill-secondary" onClick={() => void handleImportBackup()}>
                  Import &amp; Decrypt Backup
                </button>
                {backupStatus && <p className="vault-feedback">{backupStatus}</p>}
                {backupError && <p className="vault-error-text" role="alert">{backupError}</p>}
              </div>
            </article>
          </div>
        </section>
      </div>

      <FilePreviewModal
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
        onDownload={() => previewTarget && void downloadBlobRecord(previewTarget.source, previewTarget.id)}
      />
    </main>
  );
}
