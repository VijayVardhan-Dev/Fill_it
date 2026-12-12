import './style.css';
import ReactDOM from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import type { FieldContext, FillableField, KnowledgeGraph, VaultLockStatus } from '../../core/types';
import { extractFieldContext } from './contextExtractor';
import { listenForFieldInteractions, type FieldTargetState } from './domListener';
import { FillItPopover } from './components/FillItPopover';
import { SilentLearnToast } from './components/SilentLearnToast';
import { getGraphSnapshot, sendGraphMessage, sendRuntimeMessage, subscribeToGraph, subscribeToVaultStatus } from '../../core/storageBridge';
import { watchSilentLearning } from './silentLearner';
import { listenForShakeToAsk } from './shakeDetector';

function FillItController({ uiRoot }: { uiRoot: HTMLElement }) {
  const [activeField, setActiveField] = useState<FillableField | null>(null);
  const [anchorElement, setAnchorElement] = useState<HTMLElement | null>(null);
  const [context, setContext] = useState<FieldContext | null>(null);
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultLockStatus>({ enabled: false, locked: false });
  const [learnCandidate, setLearnCandidate] = useState<{ field: FillableField; label: string; value: string } | null>(null);
  const [copilotField, setCopilotField] = useState<FillableField | null>(null);
  const fieldStateRef = useRef<FieldTargetState>({
    lastFocusedInput: null,
    lastHoveredInput: null,
  });

  useEffect(() => {
    let mounted = true;
    void sendRuntimeMessage<VaultLockStatus>({ type: 'GET_VAULT_STATUS' }).then((status) => {
      if (mounted && status) setVaultStatus(status);
    });
    void getGraphSnapshot().then((snapshot) => {
      if (mounted) setGraph(snapshot);
    });
    const unsubGraph = subscribeToGraph((snapshot) => {
      if (mounted) setGraph(snapshot);
    });
    const unsubVault = subscribeToVaultStatus((status) => {
      if (!mounted) return;
      setVaultStatus(status);
      if (status.locked) {
        setGraph(null);
        setLearnCandidate(null);
      } else {
        void getGraphSnapshot().then((snapshot) => {
          if (mounted) setGraph(snapshot);
        });
      }
    });
    return () => {
      mounted = false;
      unsubGraph();
      unsubVault();
    };
  }, []);

  useEffect(() => {
    if (!graph) return;
    return watchSilentLearning(graph, uiRoot, (field, label, value) => setLearnCandidate({ field, label, value }));
  }, [graph, uiRoot]);

  useEffect(() => {
    const stopListening = listenForFieldInteractions(uiRoot, {
      onField(field, anchor) {
        try {
          // Only extract context after the user focuses or clicks an eligible field.
          setActiveField(field);
          setAnchorElement(anchor ?? field);
          setContext(extractFieldContext(field));
          setCopilotField(null);
        } catch {
          setActiveField(null);
          setAnchorElement(null);
          setContext(null);
        }
      },
      onDismiss() {
        setActiveField(null);
        setAnchorElement(null);
        setContext(null);
        setCopilotField(null);
      },
    }, fieldStateRef.current);
    return stopListening;
  }, [uiRoot]);

  useEffect(() => listenForShakeToAsk({
    uiRoot,
    fieldState: fieldStateRef.current,
    onAsk: (field) => {
      setActiveField(field);
      setAnchorElement(field);
      setContext(extractFieldContext(field));
      setCopilotField(field);
    },
  }), [uiRoot]);

  return (
    <>
      <FillItPopover
        field={activeField}
        anchor={anchorElement}
        context={context}
        graph={graph}
        vaultLocked={vaultStatus.locked}
        copilot={copilotField === activeField}
        onOpenCopilot={() => activeField && setCopilotField(activeField)}
        onCloseCopilot={() => setCopilotField(null)}
        onDismiss={() => {
          setActiveField(null);
          setAnchorElement(null);
          setContext(null);
          setCopilotField(null);
        }}
      />
      {learnCandidate && graph && (
        <SilentLearnToast
          label={learnCandidate.label}
          value={learnCandidate.value}
          onDismiss={() => setLearnCandidate(null)}
          onSave={() => {
            void sendGraphMessage({
              type: 'SAVE_LEARNED_FIELD',
              field: {
                personaId: graph.activePersonaId,
                label: learnCandidate.label,
                value: learnCandidate.value,
                fieldType: learnCandidate.field.tagName.toLowerCase(),
                source: 'manual entry',
              },
            }).then((updated) => {
              if (updated) setGraph(updated);
              setLearnCandidate(null);
            });
          }}
        />
      )}
    </>
  );
}

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_idle',
  cssInjectionMode: 'ui',

  async main(ctx) {
    try {
      if (window !== window.top) {
        try {
          // Same-origin child frames are handled by the top-level iframe bridge.
          void window.parent.document;
          return;
        } catch {
          // Cross-origin frames keep their standalone UI because the parent cannot inspect them.
        }
      }

      const ui = await createShadowRootUi(ctx, {
        name: 'fillit-shadow-ui',
        position: 'overlay',
        zIndex: 2147483647,
        onMount(container) {
          const uiRoot = document.createElement('div');
          uiRoot.dataset.fillitUiRoot = 'true';
          container.append(uiRoot);
          const root = ReactDOM.createRoot(uiRoot);
          root.render(<FillItController uiRoot={uiRoot} />);
          return root;
        },
        onRemove(root) {
          root?.unmount();
        },
      });

      ui.mount();
    } catch {
      // Restricted or unusual pages should remain untouched if UI setup fails.
    }
  },
});
