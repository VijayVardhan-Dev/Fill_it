import { autoUpdate, computePosition, flip, offset, shift, size, type VirtualElement } from '@floating-ui/dom';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { matchGraph } from '../../../core/matcherEngine';
import { askAiCopilot, generateTextareaDrafts } from '../../../core/aiCoPilotEngine';
import type {
  AiFieldExplanation,
  BridgeSessionState,
  FieldContext,
  FillableField,
  KnowledgeGraph,
  PersonaId,
  ReceivedFileMeta,
  SerializedBridgeFile,
  SuggestionOption,
  TextareaDraft,
} from '../../../core/types';
import { injectFileIntoElement, injectNativeValue } from '../valueInjector';
import { sendRuntimeMessage, subscribeToBridgeStorage } from '../../../core/storageBridge';
import { base64ToBytes } from '../../../core/pipeBridge';
import { allowNativeFilePicker } from '../domListener';

interface FillItPopoverProps {
  field: FillableField | null;
  anchor?: HTMLElement | null;
  context: FieldContext | null;
  graph: KnowledgeGraph | null;
  vaultLocked?: boolean;
  onDismiss(): void;
  copilot?: boolean;
  onOpenCopilot?(): void;
  onCloseCopilot?(): void;
}

function preventFocusSteal(event: ReactMouseEvent<HTMLButtonElement>): void {
  // Keep the host field focused until the click handler injects its value.
  event.preventDefault();
}

function createViewportReference(target: HTMLElement): HTMLElement | VirtualElement {
  if (target.ownerDocument === window.document) return target;

  const innerRect = target.getBoundingClientRect();
  let left = innerRect.left;
  let top = innerRect.top;
  let currentDocument = target.ownerDocument;

  try {
    while (currentDocument !== window.document) {
      const frame = currentDocument.defaultView?.frameElement as HTMLIFrameElement | null;
      if (!frame) break;
      const frameRect = frame.getBoundingClientRect();
      left += frameRect.left;
      top += frameRect.top;
      currentDocument = frame.ownerDocument;
    }
  } catch {
    // The field was detached or its frame became inaccessible while measuring.
  }

  return {
    getBoundingClientRect: () => new DOMRect(left, top, innerRect.width, innerRect.height),
  };
}

function formatBridgeStatus(state: BridgeSessionState | null): string {
  if (!state) return 'Connecting on same Wi-Fi…';
  if (state.lastError) return state.lastError;
  if (state.connectionState === 'receiving') {
    return `Receiving ${state.activeFileName || 'file'}… ${state.transferProgress}%`;
  }
  if (state.peerConnected || state.connectionState === 'peer_connected') {
    return 'Phone connected · ready to send';
  }
  if (state.connectionState === 'reconnecting') {
    return 'Reconnecting…';
  }
  if (state.connectionState === 'connecting') {
    return 'Starting same-Wi-Fi bridge…';
  }
  return 'Waiting for scan…';
}

export function FillItPopover({ field, anchor, context, graph, vaultLocked = false, onDismiss, copilot = false, onOpenCopilot, onCloseCopilot }: FillItPopoverProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [personaId, setPersonaId] = useState<PersonaId>(graph?.activePersonaId || 'developer');
  const [activeIndex, setActiveIndex] = useState(0);
  const [fillError, setFillError] = useState('');
  const [explanation, setExplanation] = useState<AiFieldExplanation | null>(null);
  const [drafts, setDrafts] = useState<TextareaDraft[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [refinement, setRefinement] = useState<'Shorter' | 'More Technical' | 'Formal' | undefined>();

  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [fileStatus, setFileStatus] = useState('');
  const [copiedBridgeUrl, setCopiedBridgeUrl] = useState(false);
  const [previewData, setPreviewData] = useState<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    url: string;
    loadFailed?: boolean;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const qrRef = useRef<HTMLCanvasElement>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const isFileField = field?.tagName === 'INPUT' && (field as HTMLInputElement).type === 'file';
  const isRightDockMode = !copilot;
  const positionTarget = anchor && anchor.isConnected ? anchor : field;

  useEffect(() => {
    if (graph?.activePersonaId) {
      setPersonaId(graph.activePersonaId);
    }
  }, [graph?.activePersonaId]);

  const persona = graph?.personas.find((item) => item.id === personaId) ?? graph?.personas[0];
  const suggestions = useMemo(() => {
    if (!context || !graph || !persona) return [];
    const primary = matchGraph(context, graph, persona.id);
    const seen = new Set(primary.map((item) => item.value.trim()));
    const extras: SuggestionOption[] = [];
    for (const other of graph.personas) {
      if (other.id === persona.id) continue;
      for (const option of matchGraph(context, graph, other.id)) {
        const key = option.value.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        extras.push(option);
      }
    }
    return [...primary, ...extras];
  }, [context, graph, persona]);

  // Clear pending timers on unmount or target change.
  useEffect(() => () => {
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  // Reset text/AI/preview state when target field or persona changes, without destroying file bridge session.
  useEffect(() => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    setActiveIndex(0);
    setFillError('');
    setExplanation(null);
    setDrafts([]);
    setAiError('');
    setRefinement(undefined);
    setPreviewData(null);
    setPreviewLoading(false);
  }, [field, context, personaId]);

  useEffect(() => {
    const url = previewData?.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [previewData?.url]);

  useEffect(() => {
    if (!isFileField) {
      setFileStatus('');
      return;
    }
    let active = true;
    const startAndLoad = async () => {
      const [lists, state] = await Promise.all([
        sendRuntimeMessage<{ receivedFiles: ReceivedFileMeta[] }>({ type: 'LIST_BRIDGE_FILES' }),
        sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' }),
      ]);
      if (!active) return;
      if (lists) {
        setReceivedFiles(lists.receivedFiles ?? []);
      }
      if (state) setBridgeState(state);
    };
    void startAndLoad();

    const unsub = subscribeToBridgeStorage({
      onState(nextState) {
        if (active) setBridgeState(nextState);
      },
      onFilesChanged() {
        void sendRuntimeMessage<{ receivedFiles: ReceivedFileMeta[] }>({
          type: 'LIST_BRIDGE_FILES',
        }).then((lists) => {
          if (active && lists) {
            setReceivedFiles(lists.receivedFiles ?? []);
          }
        });
      },
    });
    return () => {
      active = false;
      unsub();
    };
  }, [isFileField, field]);

  useEffect(() => {
    if (!isFileField || previewData || !bridgeState?.bridgeUrl || !qrRef.current) return;
    let active = true;
    const canvas = qrRef.current;
    const url = bridgeState.bridgeUrl;
    void import('qrcode').then(({ default: QRCode }) => {
      if (!active || !canvas.isConnected) return;
      return QRCode.toCanvas(canvas, url, {
        width: 144,
        margin: 1,
        color: { dark: '#111827', light: '#ffffff' },
      });
    });
    return () => {
      active = false;
    };
  }, [isFileField, previewData, bridgeState?.bridgeUrl]);

  async function openBridgePreview(file: ReceivedFileMeta): Promise<void> {
    setPreviewLoading(true);
    setFileStatus('');
    try {
      const serialized = await sendRuntimeMessage<SerializedBridgeFile>({
        type: 'GET_BRIDGE_FILE_DATA',
        fileSource: 'received',
        fileId: file.id,
      });
      if (!serialized) throw new Error('Could not load file for preview.');
      const bytes = base64ToBytes(serialized.base64);
      const blob = new Blob([new Uint8Array(bytes)], {
        type: serialized.mimeType || 'application/octet-stream',
      });
      const url = URL.createObjectURL(blob);
      setPreviewData({
        id: file.id,
        name: serialized.name,
        mimeType: serialized.mimeType || file.mimeType,
        size: file.size,
        url,
      });
    } catch (error) {
      setFileStatus(error instanceof Error ? error.message : 'Preview unavailable.');
    } finally {
      setPreviewLoading(false);
    }
  }

  async function fillBridgeFile(sourceType: 'received' | 'vault', id: string): Promise<void> {
    if (!isFileField || !field) return;
    const targetInput = field as HTMLInputElement;
    setFileStatus('Preparing file…');
    try {
      const serialized = await sendRuntimeMessage<SerializedBridgeFile>({
        type: 'GET_BRIDGE_FILE_DATA',
        fileSource: sourceType,
        fileId: id,
      });
      if (!serialized) throw new Error('Could not load this file from local storage.');
      const bytes = base64ToBytes(serialized.base64);
      const sourceFile = new File([new Uint8Array(bytes)], serialized.name, {
        type: serialized.mimeType || 'application/octet-stream',
        lastModified: serialized.lastModified || Date.now(),
      });
      let finalFile = sourceFile;
      let operations: string[] = [];
      if (context?.fileConstraints) {
        const { mutateFile } = await import('../../../core/fileMutator');
        const result = await mutateFile(sourceFile, context.fileConstraints);
        finalFile = result.file;
        operations = result.operations;
      }
      if (!targetInput.isConnected || !injectFileIntoElement(targetInput, finalFile)) {
        throw new Error('This dropzone rejected the file.');
      }
      setFileStatus(operations.length ? `Auto-Mutated · ${operations.join(' · ')}` : `Filled ${finalFile.name}`);
      if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = window.setTimeout(() => {
        dismissTimerRef.current = null;
        onDismiss();
      }, 500);
    } catch (error) {
      setFileStatus(error instanceof Error ? error.message : 'Could not prepare this file.');
    }
  }

  useEffect(() => {
    if (!copilot || !context || !graph) return;
    let cancelled = false;
    const packet = {
      fieldLabel: context.explicitText[0] || context.nearbyText[0] || context.sectionText[0] || '',
      fieldType: context.fieldType,
      constraints: [context.autocomplete, context.name, context.id].filter(Boolean),
      helperText: context.helperText,
      errorText: context.errorText,
      pageTitle: context.pageTitle,
      pageCompany: context.pageCompany,
    };
    setAiLoading(true);
    setAiError('');
    const request = field?.tagName === 'TEXTAREA'
      ? generateTextareaDrafts(packet.fieldLabel || packet.helperText[0] || 'this question', graph, refinement).then((result) => {
          if (!cancelled) setDrafts(result);
        })
      : askAiCopilot(packet, graph).then((result) => {
          if (!cancelled) setExplanation(result);
        });
    void request
      .catch((error: unknown) => {
        if (!cancelled) setAiError(error instanceof Error ? error.message : 'AI request failed.');
      })
      .finally(() => {
        if (!cancelled) setAiLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [copilot, context, graph, field, refinement]);

  useEffect(() => {
    if (isRightDockMode) return;
    const popup = popupRef.current;
    if (!positionTarget || !popup || !copilot || !positionTarget.isConnected) return;

    const updatePosition = () => {
      const reference = createViewportReference(positionTarget);
      void computePosition(reference, popup, {
        strategy: 'fixed',
        placement: context?.isDropdownField ? 'top-start' : 'bottom-start',
        middleware: [
          offset(8),
          flip({
            padding: 8,
            fallbackPlacements: context?.isDropdownField ? ['right-start'] : undefined,
          }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply({ availableHeight, elements }) {
              elements.floating.style.maxHeight = `${Math.max(180, availableHeight)}px`;
              elements.floating.style.overflowY = 'auto';
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (!positionTarget.isConnected || !popup.isConnected) return;
        popup.style.left = `${x}px`;
        popup.style.top = `${y}px`;
      }).catch(() => {
        // Element detached between frames.
      });
    };

    return autoUpdate(positionTarget, popup, updatePosition);
  }, [isRightDockMode, positionTarget, context?.isDropdownField, copilot]);

  useEffect(() => {
    if (!field || (!suggestions.length && !isFileField && !copilot && !vaultLocked)) return;

    const onKeyDown = (event: Event) => {
      const keyboardEvent = event as KeyboardEvent;
      if (keyboardEvent.key === 'Escape') {
        keyboardEvent.preventDefault();
        onDismiss();
        return;
      }
      if (isFileField || copilot || !suggestions.length) return;
      if (keyboardEvent.key === 'ArrowDown' || keyboardEvent.key === 'ArrowUp') {
        keyboardEvent.preventDefault();
        const delta = keyboardEvent.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => (index + delta + suggestions.length) % suggestions.length);
      } else if (keyboardEvent.key === 'Enter') {
        const option = suggestions[activeIndex];
        if (option) {
          keyboardEvent.preventDefault();
          fill(option);
        }
      }
    };

    field.addEventListener('keydown', onKeyDown);
    return () => field.removeEventListener('keydown', onKeyDown);
  }, [field, isFileField, copilot, suggestions, activeIndex, onDismiss]);

  function fill(option: SuggestionOption) {
    if (!field || !field.isConnected) {
      onDismiss();
      return;
    }
    if (injectNativeValue(field, option.value)) onDismiss();
    else setFillError('This control could not accept that value.');
  }

  if (!field || !context || !field.isConnected) return null;

  if (vaultLocked) {
    return (
      <section aria-label="FillIt Vault locked" className="fillit-wheel-dock">
        <button
          type="button"
          className="fillit-wheel-pill fillit-wheel-pill--center fillit-wheel-pill--empty"
          onMouseDown={preventFocusSteal}
          onClick={() => void sendRuntimeMessage({ type: 'OPEN_VAULT' })}
          title="Open FillIt Knowledge Vault to unlock"
        >
          <span>Vault locked · Unlock</span>
        </button>
        <div className="fillit-wheel-controls">
          <button
            type="button"
            className="fillit-wheel-esc"
            onMouseDown={preventFocusSteal}
            onClick={onDismiss}
          >
            esc
          </button>
        </div>
      </section>
    );
  }

  if (!graph || !persona) return null;

  const stepSuggestion = (delta: number) => {
    if (!suggestions.length) return;
    setActiveIndex((index) => (index + delta + suggestions.length) % suggestions.length);
  };

  if (isFileField) {
    const latestReceived = receivedFiles[0];
    return (
      <section aria-label="FillIt phone file bridge" className="fillit-wheel-dock">
        {latestReceived && !previewData && (
          <div className="fillit-wheel-qr-top">
            <button
              type="button"
              className="fillit-wheel-pill fillit-wheel-pill--near fillit-wheel-pill--above fillit-wheel-qr-fill"
              onMouseDown={preventFocusSteal}
              onClick={() => void fillBridgeFile('received', latestReceived.id)}
              title={`Fill ${latestReceived.name} (${Math.max(1, Math.round(latestReceived.size / 1024))} KB)`}
            >
              <span>Fill · {latestReceived.name}</span>
            </button>
            <button
              type="button"
              className="fillit-wheel-pill-btn"
              onMouseDown={preventFocusSteal}
              disabled={previewLoading}
              onClick={() => void openBridgePreview(latestReceived)}
              title={`Preview ${latestReceived.name}`}
            >
              {previewLoading ? '…' : 'Preview'}
            </button>
          </div>
        )}

        {previewData ? (
          <div className="fillit-wheel-preview-card" role="region" aria-label={`Preview ${previewData.name}`}>
            <div className="fillit-wheel-preview-head">
              <strong title={previewData.name}>{previewData.name}</strong>
              <small>{Math.max(1, Math.round(previewData.size / 1024))} KB</small>
            </div>
            <div className="fillit-wheel-preview-stage">
              {previewData.mimeType.startsWith('image/') && !previewData.loadFailed ? (
                <img
                  src={previewData.url}
                  alt={previewData.name}
                  onError={() => setPreviewData((prev) => prev ? { ...prev, loadFailed: true } : null)}
                />
              ) : previewData.mimeType === 'application/pdf' && !previewData.loadFailed ? (
                <iframe
                  src={previewData.url}
                  title={previewData.name}
                  onError={() => setPreviewData((prev) => prev ? { ...prev, loadFailed: true } : null)}
                />
              ) : (
                <div className="fillit-wheel-preview-fallback">
                  <span>{previewData.name.split('.').pop()?.toUpperCase().slice(0, 5) || 'FILE'}</span>
                  <p>
                    {previewData.loadFailed
                      ? 'Preview blocked on this site. Open FillIt popup or Vault to view.'
                      : 'Ready to attach'}
                  </p>
                </div>
              )}
            </div>
            <div className="fillit-wheel-preview-actions">
              <button
                type="button"
                className="fillit-wheel-preview-primary"
                onMouseDown={preventFocusSteal}
                onClick={() => {
                  const id = previewData.id;
                  setPreviewData(null);
                  void fillBridgeFile('received', id);
                }}
              >
                Fill into form
              </button>
              <button
                type="button"
                className="fillit-wheel-pill-btn"
                onMouseDown={preventFocusSteal}
                onClick={() => setPreviewData(null)}
              >
                Back
              </button>
            </div>
          </div>
        ) : (
          <div className="fillit-wheel-qr-card">
            {bridgeState?.bridgeUrl ? (
              <>
                <div className="fillit-wheel-qr-frame">
                  <canvas ref={qrRef} aria-label="QR code for same-network phone file transfer" />
                </div>
                <p className="fillit-wheel-qr-title">Scan with phone</p>
                <p className="fillit-wheel-qr-prompt">Both devices must be on the same Wi-Fi</p>
                <p role="status" className="fillit-wheel-qr-status">
                  <span
                    className={`fillit-wheel-qr-dot ${bridgeState.peerConnected ? 'fillit-wheel-qr-dot--ready' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{fileStatus || formatBridgeStatus(bridgeState)}</span>
                </p>
              </>
            ) : (
              <div className="fillit-wheel-qr-empty">
                <p className="fillit-wheel-qr-title">Same Wi-Fi required</p>
                <p className="fillit-wheel-qr-prompt">
                  {bridgeState?.lastError || 'Run npm run relay (or npm run dev) with both devices on the same Wi-Fi.'}
                </p>
              </div>
            )}
          </div>
        )}

        <div className="fillit-wheel-controls">
          <button
            type="button"
            className="fillit-wheel-esc"
            onMouseDown={preventFocusSteal}
            onClick={onDismiss}
          >
            esc
          </button>
          <button
            type="button"
            aria-label="New QR session"
            title="New QR"
            className="fillit-wheel-keycap"
            onMouseDown={preventFocusSteal}
            onClick={() => void sendRuntimeMessage<BridgeSessionState>({ type: 'RESET_BRIDGE_SESSION' }).then((s) => s && setBridgeState(s))}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M9.5 4.5A3.8 3.8 0 0 0 2.7 4M2.5 2v2.5H5M2.5 7.5A3.8 3.8 0 0 0 9.3 8M9.5 10V7.5H7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {bridgeState?.bridgeUrl && (
            <button
              type="button"
              className="fillit-wheel-pill-btn"
              onMouseDown={preventFocusSteal}
              onClick={() => {
                void navigator.clipboard?.writeText(bridgeState.bridgeUrl).then(() => {
                  setCopiedBridgeUrl(true);
                  if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = window.setTimeout(() => {
                    copyTimerRef.current = null;
                    setCopiedBridgeUrl(false);
                  }, 1500);
                }).catch(() => {});
              }}
            >
              {copiedBridgeUrl ? 'Copied' : 'Copy'}
            </button>
          )}
          <button
            type="button"
            className="fillit-wheel-pill-btn"
            onMouseDown={preventFocusSteal}
            onClick={() => {
              allowNativeFilePicker(field as HTMLInputElement);
              (field as HTMLInputElement).click();
            }}
          >
            Browse
          </button>
        </div>
      </section>
    );
  }

  if (!copilot) {
    const count = suggestions.length;
    const wheelSlots: Array<{ option: SuggestionOption; index: number; offset: number }> = [];
    if (count > 0) {
      for (const rel of [-2, -1, 0, 1, 2]) {
        if (count < 5) {
          const idx = activeIndex + rel;
          if (idx >= 0 && idx < count) {
            wheelSlots.push({ option: suggestions[idx]!, index: idx, offset: rel });
          }
        } else {
          const idx = (activeIndex + rel + count) % count;
          wheelSlots.push({ option: suggestions[idx]!, index: idx, offset: rel });
        }
      }
    }

    const maxTicks = Math.min(count, 7);
    const tickStart = count <= maxTicks ? 0 : Math.max(0, Math.min(count - maxTicks, activeIndex - Math.floor(maxTicks / 2)));
    const tickIndices = Array.from({ length: maxTicks }, (_, i) => tickStart + i);

    return (
      <section
        aria-label="FillIt suggestions"
        className="fillit-wheel-dock"
        onWheel={(event) => {
          if (!count) return;
          event.preventDefault();
          event.stopPropagation();
          stepSuggestion(event.deltaY >= 0 ? 1 : -1);
        }}
      >
        <div className="fillit-wheel-stage">
          <div className="fillit-wheel-stack" role="listbox" aria-label="Matching values">
            {count === 0 ? (
              <button
                type="button"
                className="fillit-wheel-pill fillit-wheel-pill--center fillit-wheel-pill--empty"
                onMouseDown={preventFocusSteal}
                onClick={onOpenCopilot}
                title="No matching local value — click to ask AI"
              >
                <span>No local match · Ask AI</span>
              </button>
            ) : (
              wheelSlots.map(({ option, index, offset: slotOffset }) => {
                const absOffset = Math.abs(slotOffset);
                const slotClass =
                  slotOffset === 0
                    ? 'fillit-wheel-pill--center'
                    : absOffset === 1
                      ? `fillit-wheel-pill--near ${slotOffset < 0 ? 'fillit-wheel-pill--above' : 'fillit-wheel-pill--below'}`
                      : `fillit-wheel-pill--far ${slotOffset < 0 ? 'fillit-wheel-pill--above' : 'fillit-wheel-pill--below'}`;
                return (
                  <button
                    key={`${option.id}-${slotOffset}`}
                    type="button"
                    role="option"
                    aria-selected={slotOffset === 0}
                    tabIndex={-1}
                    title={`${option.value} (${option.source})`}
                    className={`fillit-wheel-pill ${slotClass}`}
                    onMouseDown={preventFocusSteal}
                    onClick={() => {
                      if (slotOffset === 0) fill(option);
                      else setActiveIndex(index);
                    }}
                    onDoubleClick={() => fill(option)}
                  >
                    <span>{option.value}</span>
                  </button>
                );
              })
            )}
          </div>

          {count > 1 && (
            <div className="fillit-wheel-ticks" aria-hidden="true">
              {tickIndices.map((idx) => (
                <button
                  key={idx}
                  type="button"
                  tabIndex={-1}
                  className={`fillit-wheel-tick ${idx === activeIndex ? 'fillit-wheel-tick--active' : ''}`}
                  onMouseDown={preventFocusSteal}
                  onClick={() => setActiveIndex(idx)}
                />
              ))}
            </div>
          )}
        </div>

        <div className="fillit-wheel-controls">
          <button
            type="button"
            className="fillit-wheel-esc"
            onMouseDown={preventFocusSteal}
            onClick={onDismiss}
          >
            esc
          </button>
          <button
            type="button"
            aria-label="Next suggestion"
            className="fillit-wheel-keycap"
            disabled={count <= 1}
            onMouseDown={preventFocusSteal}
            onClick={() => stepSuggestion(1)}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M6 2.5V9.5M6 9.5L3 6.5M6 9.5L9 6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="Previous suggestion"
            className="fillit-wheel-keycap"
            disabled={count <= 1}
            onMouseDown={preventFocusSteal}
            onClick={() => stepSuggestion(-1)}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M6 9.5V2.5M6 2.5L3 5.5M6 2.5L9 5.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>

        {fillError && <p role="status" className="fillit-wheel-error">{fillError}</p>}
      </section>
    );
  }

  return (
    <section
      ref={popupRef}
      aria-label="FillIt AI Co-Pilot"
      className="fillit-popover"
      style={{ left: 8, top: 8 }}
    >
      <header className="fillit-popover__header">
        <div className="fillit-brand">
          <span className="fillit-brand__mark" aria-hidden="true">F</span>
          <div>
            <p className="fillit-brand__name">FillIt</p>
            <p className="fillit-brand__subtitle">AI Co-Pilot · private by default</p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Close suggestions"
          className="fillit-close"
          onMouseDown={preventFocusSteal}
          onClick={onDismiss}
        >
          ×
        </button>
      </header>

      <div className="fillit-mode-bar" role="tablist" aria-label="FillIt mode">
        <button type="button" role="tab" aria-selected={false} className="fillit-mode" onMouseDown={preventFocusSteal} onClick={onCloseCopilot}>Suggestions</button>
        <button type="button" role="tab" aria-selected={true} className="fillit-mode" onMouseDown={preventFocusSteal} onClick={onOpenCopilot}>AI Co-Pilot</button>
      </div>

      <div className="fillit-copilot">
        {aiLoading && <p className="fillit-ai-status">Synthesizing from your local Knowledge Vault…</p>}
        {aiError && <p role="alert" className="fillit-error">{aiError}</p>}
        {explanation && (
          <div className="fillit-explanation">
            <strong>{explanation.summary}</strong>
            <p>{explanation.whatToWrite}</p>
            <ul>{explanation.tips.map((tip) => <li key={tip}>{tip}</li>)}</ul>
          </div>
        )}
        {drafts.length > 0 && (
          <>
            <div className="fillit-refiners" aria-label="Draft refiners">
              {(['Shorter', 'More Technical', 'Formal'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={refinement === item}
                  className="fillit-refiner"
                  onMouseDown={preventFocusSteal}
                  onClick={() => setRefinement((prev) => (prev === item ? undefined : item))}
                >
                  {item}
                </button>
              ))}
            </div>
            <div className="fillit-drafts">
              {drafts.map((draft) => (
                <button key={draft.id} type="button" className="fillit-draft" onMouseDown={preventFocusSteal} onClick={() => fill({ id: draft.id, label: draft.label, value: draft.value, source: 'AI Co-Pilot', personaId: persona.id })}>
                  <span className="fillit-draft__label">{draft.label}</span>
                  <span className="fillit-draft__value">{draft.value}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <footer className="fillit-popover__footer">
        <span className="fillit-footer__keys">Shake or Alt + / to ask · click a draft to fill</span>
      </footer>
      {fillError && <p role="status" className="fillit-error">{fillError}</p>}
    </section>
  );
}
