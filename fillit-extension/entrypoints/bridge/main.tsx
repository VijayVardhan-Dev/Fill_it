import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import ReactDOM from 'react-dom/client';
import { BridgeSenderClient, type SenderConnectionState } from '../../core/bridgeSender';
import { base64UrlToBytes } from '../../core/pipeBridge';

const pageStyle: CSSProperties = {
  minHeight: '100vh',
  boxSizing: 'border-box',
  margin: 0,
  padding: '28px 16px 48px',
  background: '#0d1117',
  color: '#f5f7fb',
  fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, ui-sans-serif, system-ui, sans-serif',
};

const cardStyle: CSSProperties = {
  maxWidth: 480,
  margin: '0 auto',
  padding: 24,
  display: 'grid',
  gap: 16,
  border: '1px solid #273142',
  borderRadius: 22,
  background: '#151b25',
  boxShadow: '0 20px 60px rgba(0, 0, 0, .32)',
};

const buttonCardStyle = (disabled: boolean, accent = false): CSSProperties => ({
  display: 'grid',
  gap: 4,
  padding: '15px 16px',
  border: `1px solid ${accent ? '#4c63dd' : '#324056'}`,
  borderRadius: 14,
  background: accent ? 'linear-gradient(145deg, #212c56, #19213e)' : '#1b2330',
  textAlign: 'center',
  cursor: disabled ? 'wait' : 'pointer',
  opacity: disabled ? 0.65 : 1,
});

interface TransferItem {
  id: string;
  name: string;
  sizeLabel: string;
  status: 'optimizing' | 'sending' | 'sent' | 'error';
  progress: number;
  note?: string;
}

function inferImageFromName(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  if (file.type && file.type !== 'application/octet-stream') return false;
  return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function decodeOrientedBitmap(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return await createImageBitmap(file);
  }
}

async function optimizePhoto(file: File): Promise<File> {
  if (!inferImageFromName(file) || file.type === 'image/svg+xml' || file.type === 'image/gif') {
    return file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await decodeOrientedBitmap(file);
  } catch {
    // Some browsers cannot decode HEIC/RAW directly; send original bytes untouched.
    return file;
  }

  try {
    // Portrait-safe: cap longest edge at 2048px instead of forcing 16:9 1920x1080 bounds.
    const maxEdge = 2048;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 2.5 * 1024 * 1024 && (file.type === 'image/jpeg' || file.type === 'image/png')) {
      return file;
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return file;

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), 'image/jpeg', 0.88),
    );
    if (!blob) return file;

    // Only keep optimized JPEG if it actually reduced size or converted a non-web format.
    if (blob.size >= file.size && (file.type === 'image/jpeg' || file.type === 'image/png')) {
      return file;
    }

    const baseName = file.name.includes('.') ? file.name.replace(/\.[^.]+$/, '.jpg') : `${file.name || 'photo'}.jpg`;
    return new File([blob], baseName, {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    });
  } finally {
    bitmap.close();
  }
}

function connectionBadge(state: SenderConnectionState, peerConnected: boolean): { text: string; color: string; bg: string } {
  if (peerConnected || state === 'connected') {
    return { text: 'Laptop connected · E2EE ready', color: '#73e6a1', bg: 'rgba(26, 86, 54, 0.45)' };
  }
  if (state === 'waiting_for_laptop') {
    return { text: 'Waiting for laptop…', color: '#facc15', bg: 'rgba(113, 88, 12, 0.4)' };
  }
  if (state === 'http_fallback') {
    return { text: 'HTTP relay fallback active', color: '#93c5fd', bg: 'rgba(30, 58, 138, 0.45)' };
  }
  if (state === 'reconnecting') {
    return { text: 'Reconnecting to relay…', color: '#fdba74', bg: 'rgba(124, 45, 18, 0.45)' };
  }
  return { text: 'Connecting…', color: '#aeb8c9', bg: 'rgba(51, 65, 85, 0.45)' };
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('s') ?? '';
  const relayParam = params.get('r');
  const relayUrl = (relayParam || window.location.origin).replace(/\/+$/, '');
  const keyBase64 = window.location.hash.startsWith('#k=') ? decodeURIComponent(window.location.hash.slice(3)) : '';

  const [connState, setConnState] = useState<SenderConnectionState>('connecting');
  const [peerConnected, setPeerConnected] = useState(false);
  const [invalidKey, setInvalidKey] = useState(false);
  const [optimizePhotos, setOptimizePhotos] = useState(true);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<TransferItem[]>([]);
  const senderRef = useRef<BridgeSenderClient | null>(null);

  useEffect(() => {
    if (!sessionId || !keyBase64) return;
    let rawKey: Uint8Array;
    try {
      rawKey = base64UrlToBytes(keyBase64);
    } catch {
      setInvalidKey(true);
      return;
    }
    setInvalidKey(false);

    const client = new BridgeSenderClient({
      relayUrl,
      sessionId,
      rawKey,
      callbacks: {
        onConnectionChange(nextState, peer) {
          setConnState(nextState);
          setPeerConnected(peer);
        },
      },
    });
    senderRef.current = client;
    client.start();
    return () => {
      client.close();
      senderRef.current = null;
    };
  }, [relayUrl, sessionId, keyBase64]);

  async function sendFiles(fileList: FileList | null, inputEl?: HTMLInputElement): Promise<void> {
    if (!fileList || fileList.length === 0 || !senderRef.current) return;
    const files = Array.from(fileList);
    if (inputEl) inputEl.value = '';

    setBusy(true);
    try {
      for (const file of files) {
        const itemId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const isImg = inferImageFromName(file);
        setItems((prev) => [
          {
            id: itemId,
            name: file.name || 'file',
            sizeLabel: formatBytes(file.size),
            status: optimizePhotos && isImg ? 'optimizing' : 'sending',
            progress: 0,
          },
          ...prev,
        ]);

        try {
          const prepared = optimizePhotos && isImg ? await optimizePhoto(file) : file;
          setItems((prev) =>
            prev.map((item) =>
              item.id === itemId
                ? {
                    ...item,
                    name: prepared.name,
                    sizeLabel: formatBytes(prepared.size),
                    status: 'sending',
                  }
                : item,
            ),
          );

          await senderRef.current.sendFile(prepared, (pct) => {
            setItems((prev) =>
              prev.map((item) => (item.id === itemId ? { ...item, progress: pct } : item)),
            );
          });

          setItems((prev) =>
            prev.map((item) =>
              item.id === itemId
                ? { ...item, status: 'sent', progress: 100, note: 'Delivered to laptop' }
                : item,
            ),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Transfer failed.';
          setItems((prev) =>
            prev.map((item) =>
              item.id === itemId ? { ...item, status: 'error', note: message } : item,
            ),
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  if (!sessionId || !keyBase64 || invalidKey) {
    return (
      <main style={pageStyle}>
        <section style={cardStyle}>
          <h1 style={{ margin: 0, fontSize: 24 }}>Invalid bridge link</h1>
          <p style={{ margin: 0, color: '#aeb8c9' }}>
            This QR link is missing its encrypted session key. Scan a fresh QR code from FillIt on your laptop.
          </p>
        </section>
      </main>
    );
  }

  const badge = connectionBadge(connState, peerConnected);

  return (
    <main style={pageStyle}>
      <section style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <p style={{ margin: 0, color: '#8b9cff', fontSize: 11, fontWeight: 800, letterSpacing: '.16em' }}>
            FILLIT · FILE BRIDGE
          </p>
          <span
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 600,
              color: badge.color,
              background: badge.bg,
            }}
          >
            {badge.text}
          </span>
        </div>

        <div>
          <h1 style={{ margin: '0 0 8px', fontSize: 26, letterSpacing: '-.03em' }}>
            Send photos & files to laptop
          </h1>
          <p style={{ margin: 0, color: '#aeb8c9', fontSize: 14, lineHeight: 1.55 }}>
            Encrypted end-to-end on your phone before upload. You can send multiple files in this session.
          </p>
        </div>

        <label style={buttonCardStyle(busy, true)}>
          <strong style={{ fontSize: 15 }}>Take Photo</strong>
          <small style={{ color: '#b7c4ff', fontSize: 12 }}>Open camera for documents or IDs</small>
          <input
            type="file"
            accept="image/*"
            capture="environment"
            disabled={busy}
            onChange={(event) => void sendFiles(event.currentTarget.files, event.currentTarget)}
            style={{ display: 'none' }}
          />
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <label style={buttonCardStyle(busy)}>
            <strong style={{ fontSize: 14 }}>Choose Photos</strong>
            <small style={{ color: '#9aa6ba', fontSize: 11 }}>Photo library</small>
            <input
              type="file"
              accept="image/*"
              multiple
              disabled={busy}
              onChange={(event) => void sendFiles(event.currentTarget.files, event.currentTarget)}
              style={{ display: 'none' }}
            />
          </label>

          <label style={buttonCardStyle(busy)}>
            <strong style={{ fontSize: 14 }}>Browse Files</strong>
            <small style={{ color: '#9aa6ba', fontSize: 11 }}>PDF, docs, any file</small>
            <input
              type="file"
              multiple
              disabled={busy}
              onChange={(event) => void sendFiles(event.currentTarget.files, event.currentTarget)}
              style={{ display: 'none' }}
            />
          </label>
        </div>

        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '10px 14px',
            borderRadius: 12,
            background: '#111620',
            border: '1px solid #253042',
            fontSize: 13,
            color: '#c9d2e3',
            cursor: 'pointer',
          }}
        >
          <span>
            <strong style={{ display: 'block', fontSize: 13 }}>Optimize photos for speed</strong>
            <small style={{ color: '#8a96ab', fontSize: 11 }}>
              Portrait-safe 2048px JPEG (off = original file)
            </small>
          </span>
          <input
            type="checkbox"
            checked={optimizePhotos}
            onChange={(e) => setOptimizePhotos(e.currentTarget.checked)}
            style={{ width: 18, height: 18 }}
          />
        </label>

        {items.length > 0 && (
          <div style={{ display: 'grid', gap: 8 }}>
            {items.map((item) => (
              <div
                key={item.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: '#111620',
                  border: `1px solid ${item.status === 'error' ? '#6d2837' : item.status === 'sent' ? '#24583d' : '#263144'}`,
                  display: 'grid',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
                  <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.name}
                  </strong>
                  <span style={{ color: '#8a96ab', flexShrink: 0 }}>{item.sizeLabel}</span>
                </div>
                {item.status === 'sending' || item.status === 'optimizing' ? (
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div style={{ height: 5, borderRadius: 999, background: '#242e3f', overflow: 'hidden' }}>
                      <div
                        style={{
                          width: `${item.progress}%`,
                          height: '100%',
                          background: '#6f85ff',
                          transition: 'width 120ms linear',
                        }}
                      />
                    </div>
                    <small style={{ color: '#9fb0ff', fontSize: 11 }}>
                      {item.status === 'optimizing' ? 'Preparing photo…' : `Encrypting & sending ${item.progress}%`}
                    </small>
                  </div>
                ) : (
                  <small style={{ color: item.status === 'sent' ? '#73e6a1' : '#fca5a5', fontSize: 12 }}>
                    {item.status === 'sent' ? `✓ ${item.note}` : item.note}
                  </small>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
