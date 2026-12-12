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
  VaultFileMeta,
} from '../../../core/types';
import { injectFileIntoElement, injectNativeValue } from '../valueInjector';
import { sendRuntimeMessage, subscribeToBridgeStorage } from '../../../core/storageBridge';
import { serializedBridgeFileToFile } from '../../../core/binaryStore';
import { mutateFile, slicePdf } from '../../../core/fileMutator';
import { allowNativeFilePicker } from '../domListener';
import QRCode from 'qrcode';

interface FillItPopoverProps {
  field: FillableField | null;
  anchor?: HTMLElement | null;
  context: FieldContext | null;
  graph: KnowledgeGraph | null;
  onGraphChange?(graph: KnowledgeGraph): void;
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
  if (!state) return 'Connecting to File Bridge…';
  if (state.lastError) return state.lastError;
  if (state.connectionState === 'receiving') {
    return `Receiving ${state.activeFileName || 'file'}… ${state.transferProgress}%`;
  }
  if (state.peerConnected || state.connectionState === 'peer_connected') {
    return 'Phone connected · ready to receive files';
  }
  if (state.connectionState === 'waiting') {
    return 'Waiting for phone scan…';
  }
  if (state.connectionState === 'reconnecting') {
    return 'Reconnecting to relay…';
  }
  if (state.connectionState === 'connecting') {
    return 'Connecting to relay…';
  }
  return 'Scan QR from phone to send photos or files.';
}

export function FillItPopover({ field, anchor, context, graph, onDismiss, copilot = false, onOpenCopilot, onCloseCopilot }: FillItPopoverProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [personaId, setPersonaId] = useState<PersonaId>(graph?.activePersonaId || 'developer');
  const [activeIndex, setActiveIndex] = useState(0);
  const [fillError, setFillError] = useState('');
  const [explanation, setExplanation] = useState<AiFieldExplanation | null>(null);
  const [drafts, setDrafts] = useState<TextareaDraft[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [refinement, setRefinement] = useState<'Shorter' | 'More Technical' | 'Formal' | undefined>();

  const [vaultFiles, setVaultFiles] = useState<VaultFileMeta[]>([]);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileMeta[]>([]);
  const [bridgeState, setBridgeState] = useState<BridgeSessionState | null>(null);
  const [fileStatus, setFileStatus] = useState('');
  const [showBridge, setShowBridge] = useState(false);
  const [copiedBridgeUrl, setCopiedBridgeUrl] = useState(false);
  const qrRef = useRef<HTMLCanvasElement>(null);

  const isFileField = field?.tagName === 'INPUT' && (field as HTMLInputElement).type === 'file';
  const isWheelMode = !isFileField && !copilot;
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

  // Reset text/AI state when target field or persona changes, without destroying file bridge session.
  useEffect(() => {
    setActiveIndex(0);
    setFillError('');
    setExplanation(null);
    setDrafts([]);
    setAiError('');
    setRefinement(undefined);
  }, [field, context, personaId]);

  useEffect(() => {
    if (!isFileField) {
      setShowBridge(false);
      setFileStatus('');
      return;
    }
    const loadLists = async () => {
      const lists = await sendRuntimeMessage<{ vaultFiles: VaultFileMeta[]; receivedFiles: ReceivedFileMeta[] }>({
        type: 'LIST_BRIDGE_FILES',
      });
      if (lists) {
        setVaultFiles(lists.vaultFiles ?? []);
        setReceivedFiles(lists.receivedFiles ?? []);
      }
      const state = await sendRuntimeMessage<BridgeSessionState>({ type: 'GET_BRIDGE_STATE' });
      if (state) setBridgeState(state);
    };
    void loadLists();

    return subscribeToBridgeStorage({
      onState(nextState) {
        setBridgeState(nextState);
      },
      onFilesChanged() {
        void sendRuntimeMessage<{ vaultFiles: VaultFileMeta[]; receivedFiles: ReceivedFileMeta[] }>({
          type: 'LIST_BRIDGE_FILES',
        }).then((lists) => {
          if (lists) {
            setVaultFiles(lists.vaultFiles ?? []);
            setReceivedFiles(lists.receivedFiles ?? []);
          }
        });
      },
    });
  }, [isFileField, field]);

  useEffect(() => {
    if (!showBridge || !isFileField) return;
    void sendRuntimeMessage<BridgeSessionState>({ type: 'START_BRIDGE_SESSION' }).then((state) => {
      if (state) setBridgeState(state);
    });
  }, [showBridge, isFileField]);

  useEffect(() => {
    if (!showBridge || !bridgeState?.bridgeUrl || !qrRef.current) return;
    void QRCode.toCanvas(qrRef.current, bridgeState.bridgeUrl, { width: 156, margin: 1 });
  }, [showBridge, bridgeState?.bridgeUrl]);

  async function fillBridgeFile(sourceType: 'received' | 'vault', id: string, sliceFirstPage = false): Promise<void> {
    if (!isFileField || !field) return;
    setFileStatus('Preparing file…');
    try {
      const serialized = await sendRuntimeMessage<SerializedBridgeFile>({
        type: 'GET_BRIDGE_FILE_DATA',
        fileSource: sourceType,
        fileId: id,
      });
      if (!serialized) throw new Error('Could not load this file from local storage.');
      const sourceFile = serializedBridgeFileToFile(serialized);
      const result = sliceFirstPage
        ? await slicePdf(sourceFile, [0])
        : context?.fileConstraints
          ? await mutateFile(sourceFile, context.fileConstraints)
          : { file: sourceFile, operations: [] as string[] };
      if (!injectFileIntoElement(field as HTMLInputElement, result.file)) {
        throw new Error('This dropzone rejected the file.');
      }
      setFileStatus(result.operations.length ? `Auto-Mutated · ${result.operations.join(' · ')}` : `Filled ${result.file.name}`);
      window.setTimeout(onDismiss, 500);
    } catch (error) {
      setFileStatus(error instanceof Error ? error.message : 'Could not prepare this file.');
    }
  }

  useEffect(() => {
    if (!copilot || !context || !graph) return;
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
      ? generateTextareaDrafts(packet.fieldLabel || packet.helperText[0] || 'this question', graph, refinement).then(setDrafts)
      : askAiCopilot(packet, graph).then(setExplanation);
    void request.catch((error: unknown) => setAiError(error instanceof Error ? error.message : 'AI request failed.')).finally(() => setAiLoading(false));
  }, [copilot, context, graph, field, refinement]);

  useEffect(() => {
    if (isWheelMode) return;
    const popup = popupRef.current;
    if (!positionTarget || !popup || (!copilot && !isFileField) || !positionTarget.isConnected) return;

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
  }, [isWheelMode, positionTarget, context?.isDropdownField, copilot, isFileField]);

  useEffect(() => {
    if (!field || !suggestions.length) return;

    const onKeyDown = (event: Event) => {
      const keyboardEvent = event as KeyboardEvent;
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
      } else if (keyboardEvent.key === 'Escape') {
        keyboardEvent.preventDefault();
        onDismiss();
      }
    };

    field.addEventListener('keydown', onKeyDown);
    return () => field.removeEventListener('keydown', onKeyDown);
  }, [field, suggestions, activeIndex, onDismiss]);

  function fill(option: SuggestionOption) {
    if (!field || !field.isConnected) {
      onDismiss();
      return;
    }
    if (injectNativeValue(field, option.value)) onDismiss();
    else setFillError('This control could not accept that value.');
  }

  if (!field || !context || !graph || !persona || !field.isConnected) return null;

  const stepSuggestion = (delta: number) => {
    if (!suggestions.length) return;
    setActiveIndex((index) => (index + delta + suggestions.length) % suggestions.length);
  };

  if (isWheelMode) {
    const count = suggestions.length;
    const wheelSlots: Array<{ option: SuggestionOption; index: number; offset: number }> = [];
    if (count > 0) {
      const offsets = count >= 5 ? [-2, -1, 0, 1, 2] : [-2, -1, 0, 1, 2];
      for (const rel of offsets) {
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
      aria-label="FillIt suggestions"
      className="fillit-popover fixed z-[2147483647]"
      style={{ position: 'fixed', left: 8, top: 8 }}
    >
      <header className="fillit-popover__header">
        <div className="fillit-brand">
          <span className="fillit-brand__mark" aria-hidden="true">F</span>
          <div>
            <p className="fillit-brand__name">FillIt</p>
            <p className="fillit-brand__subtitle">
              {isFileField ? 'File Bridge · E2EE' : copilot ? 'AI Co-Pilot · private by default' : context.isDropdownField ? 'Quick Select' : 'Choose a local profile value'}
            </p>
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
        {!copilot && !isFileField && (
          <button type="button" className="fillit-ask" onMouseDown={preventFocusSteal} onClick={onOpenCopilot}>? Ask AI</button>
        )}
      </header>

      {!isFileField && (
        <div className="fillit-mode-bar" role="tablist" aria-label="FillIt mode">
          <button type="button" role="tab" aria-selected={!copilot} className="fillit-mode" onMouseDown={preventFocusSteal} onClick={onCloseCopilot}>Suggestions</button>
          <button type="button" role="tab" aria-selected={copilot} className="fillit-mode" onMouseDown={preventFocusSteal} onClick={onOpenCopilot}>AI Co-Pilot</button>
        </div>
      )}

      {isFileField && (
        <div className="fillit-file-bridge">
          <div className="fillit-file-bridge__heading">
            <strong>File Bridge</strong>
            <span className="fillit-file-bridge__badge">AUTO-MUTATE</span>
          </div>
          <p className="fillit-ai-status">
            {context.fileConstraints?.suggestedCategory} · {context.fileConstraints?.maxSizeKB ? `max ${context.fileConstraints.maxSizeKB} KB` : 'size flexible'}
          </p>

          {receivedFiles.length > 0 && (
            <div className="fillit-file-section">
              <p className="fillit-file-section__label">RECEIVED FROM PHONE</p>
              <div className="fillit-file-list">
                {receivedFiles.slice(0, 4).map((file) => (
                  <div key={file.id} className="fillit-file-entry">
                    <button type="button" className="fillit-option" onMouseDown={preventFocusSteal} onClick={() => void fillBridgeFile('received', file.id)}>
                      <span className="fillit-option__value">{file.name}</span>
                      <span className="fillit-option__meta">Phone · {Math.max(1, Math.round(file.size / 1024))} KB · click to fill</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="fillit-file-section">
            <p className="fillit-file-section__label">VAULT DOCUMENTS</p>
            <div className="fillit-file-list">
              {vaultFiles.map((document) => (
                <div key={document.id} className="fillit-file-entry">
                  <button type="button" className="fillit-option" onMouseDown={preventFocusSteal} onClick={() => void fillBridgeFile('vault', document.id)}>
                    <span className="fillit-option__value">{document.name}</span>
                    <span className="fillit-option__meta">{document.mimeType.split('/')[1]?.toUpperCase() || 'FILE'} · {Math.max(1, Math.round(document.size / 1024))} KB</span>
                  </button>
                  {document.mimeType === 'application/pdf' && (
                    <button type="button" className="fillit-refiner" onMouseDown={preventFocusSteal} onClick={() => void fillBridgeFile('vault', document.id, true)}>
                      PDF Page Slicer · page 1
                    </button>
                  )}
                </div>
              ))}
              {!vaultFiles.length && <p className="fillit-ai-status">No Vault documents yet.</p>}
            </div>
          </div>

          <div className="fillit-bridge-actions">
            <button
              type="button"
              className="fillit-refiner"
              onMouseDown={preventFocusSteal}
              onClick={() => setShowBridge((v) => !v)}
            >
              {showBridge ? 'Hide QR Bridge' : 'Receive from Phone (QR)'}
            </button>
            <button
              type="button"
              className="fillit-refiner"
              onMouseDown={preventFocusSteal}
              onClick={() => {
                allowNativeFilePicker(field as HTMLInputElement);
                (field as HTMLInputElement).click();
              }}
            >
              Browse Laptop
            </button>
            <button
              type="button"
              className="fillit-refiner"
              onMouseDown={preventFocusSteal}
              onClick={() => void sendRuntimeMessage({ type: 'OPEN_VAULT' })}
            >
              Vault
            </button>
          </div>

          {showBridge && (
            <div className="fillit-bridge-qr">
              {bridgeState?.bridgeUrl ? (
                <>
                  <canvas ref={qrRef} />
                  <small className="fillit-bridge-status">{formatBridgeStatus(bridgeState)}</small>
                  <div className="fillit-bridge-actions">
                    <button
                      type="button"
                      className="fillit-refiner"
                      onMouseDown={preventFocusSteal}
                      onClick={() => {
                        void navigator.clipboard?.writeText(bridgeState.bridgeUrl).then(() => {
                          setCopiedBridgeUrl(true);
                          window.setTimeout(() => setCopiedBridgeUrl(false), 1500);
                        }).catch(() => {});
                      }}
                    >
                      {copiedBridgeUrl ? 'Copied!' : 'Copy link'}
                    </button>
                    <button
                      type="button"
                      className="fillit-refiner"
                      onMouseDown={preventFocusSteal}
                      onClick={() => void sendRuntimeMessage<BridgeSessionState>({ type: 'RESET_BRIDGE_SESSION' }).then((s) => s && setBridgeState(s))}
                    >
                      New QR
                    </button>
                  </div>
                  <small>
                    {bridgeState.transportMode === 'cloud'
                      ? 'Cross-network Cloud Relay active (works on cellular or Wi-Fi).'
                      : 'Same Wi-Fi LAN mode. For cellular, configure Cloud Relay in Vault.'}
                  </small>
                </>
              ) : (
                <small>{bridgeState?.lastError || 'No relay configured. Open Vault -> Bridge Settings or run npm run relay / npm run dev:lan.'}</small>
              )}
            </div>
          )}

          {fileStatus && <p role="status" className="fillit-ai-status">{fileStatus}</p>}
        </div>
      )}

      {!isFileField && copilot && (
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
                  <button key={item} type="button" className="fillit-refiner" onMouseDown={preventFocusSteal} onClick={() => setRefinement(item)}>{item}</button>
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
      )}

      {!isFileField && !copilot && !context.isDropdownField && (
        <div className="fillit-popover__persona-bar" role="tablist" aria-label="Persona">
          {graph.personas.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={personaId === item.id}
              className="fillit-persona"
              onMouseDown={preventFocusSteal}
              onClick={() => setPersonaId(item.id)}
              title={item.headline}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}

      {!isFileField && !copilot && context.isDropdownField && suggestions[0] && (
        <div className="fillit-quick-select" aria-label={`Quick select ${suggestions[0].value}`}>
          <span className="fillit-quick-select__bolt" aria-hidden="true">⚡</span>
          <span>Quick Select · {suggestions[0].value}</span>
        </div>
      )}

      {!isFileField && !copilot && <div className="fillit-popover__list" role="listbox" aria-label="Matching values">
        {!suggestions.length && <p className="fillit-ai-status">No matching local value. Ask AI for an explanation or draft.</p>}
        {suggestions.map((option, index) => (
          <button
            key={option.id}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            tabIndex={-1}
            className="fillit-option"
            onMouseDown={preventFocusSteal}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => fill(option)}
          >
            <span className="fillit-option__value">{option.value}</span>
            <span className="fillit-option__meta">
              {context.isDropdownField ? `⚡ Select: ${option.value}` : `${option.source} · click to fill`}
            </span>
          </button>
        ))}
      </div>}

      <footer className="fillit-popover__footer">
        <span className="fillit-footer__keys">{isFileField ? 'Choose a file or scan QR · Esc close' : copilot ? 'Shake or Alt + / to ask · click a draft to fill' : '↑ ↓ navigate · Enter fill · Esc close'}</span>
        {!context.isDropdownField && !copilot && !isFileField && <span>{persona.headline}</span>}
      </footer>
      {fillError && <p role="status" className="fillit-error">{fillError}</p>}
    </section>
  );
}
