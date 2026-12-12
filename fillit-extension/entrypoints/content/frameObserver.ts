import type { FillableField } from '../../core/types';

export const SUPPORTED_TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'email',
  'tel',
  'url',
  'search',
  'number',
  'date',
]);

export function isUiEvent(event: Event, uiRoot: HTMLElement): boolean {
  // composedPath still includes the shadow-tree nodes at the document boundary.
  return event.composedPath().includes(uiRoot);
}

export function asEligibleField(
  target: EventTarget | undefined,
  options: { includeFile?: boolean; includeSelect?: boolean; closest?: boolean } = {},
): FillableField | null {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return null;
  const element = target as HTMLElement;
  if (typeof element.matches !== 'function' || typeof element.closest !== 'function') return null;

  const candidate = options.closest
    ? (element.closest('input, textarea, select') as HTMLElement | null)
    : element;
  if (!candidate) return null;
  if (candidate.matches(':disabled, [readonly], [hidden], [aria-hidden="true"]')) return null;
  if (candidate.closest('[data-fillit-ui-root="true"]')) return null;

  if (candidate.tagName === 'TEXTAREA') return candidate as HTMLTextAreaElement;
  if (candidate.tagName === 'SELECT') {
    return options.includeSelect === false ? null : (candidate as HTMLSelectElement);
  }
  if (candidate.tagName !== 'INPUT') return null;

  const inputType = (candidate as HTMLInputElement).type.toLowerCase();
  if (inputType === 'file') {
    return options.includeFile ? (candidate as HTMLInputElement) : null;
  }
  return SUPPORTED_TEXT_INPUT_TYPES.has(inputType) ? (candidate as HTMLInputElement) : null;
}

/**
 * Attach a listener installer to the current window and any accessible same-origin
 * iframes (including dynamically inserted or reloaded iframes).
 */
export function observeAccessibleFrames(
  install: (frameWindow: Window) => () => void,
): () => void {
  const attachedWindows = new WeakSet<Window>();
  const cleanups: Array<() => void> = [];
  const hookedIframes = new WeakSet<HTMLIFrameElement>();
  const iframeLoadListeners: Array<{ iframe: HTMLIFrameElement; onLoad: () => void }> = [];

  const attachToWindow = (frameWindow: Window) => {
    if (attachedWindows.has(frameWindow)) return;
    attachedWindows.add(frameWindow);
    cleanups.push(install(frameWindow));
  };

  const inspectIframe = (iframe: HTMLIFrameElement) => {
    try {
      if (iframe.contentDocument && iframe.contentWindow) {
        attachToWindow(iframe.contentWindow);
      }
    } catch {
      // Cross-origin frames are intentionally ignored; they run their own script instance.
    }
    if (!hookedIframes.has(iframe)) {
      hookedIframes.add(iframe);
      const onLoad = () => {
        try {
          if (iframe.contentDocument && iframe.contentWindow) {
            attachToWindow(iframe.contentWindow);
          }
        } catch {
          // Cross-origin frame.
        }
      };
      iframe.addEventListener('load', onLoad);
      iframeLoadListeners.push({ iframe, onLoad });
    }
  };

  const scanAllIframes = () => {
    for (const iframe of document.querySelectorAll('iframe')) {
      inspectIframe(iframe);
    }
  };

  attachToWindow(window);
  scanAllIframes();

  const iframeObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node as Element;
        if (el.tagName === 'IFRAME') {
          inspectIframe(el as HTMLIFrameElement);
        } else if (el.querySelector('iframe')) {
          for (const nested of el.querySelectorAll('iframe')) {
            inspectIframe(nested);
          }
        }
      }
    }
  });
  iframeObserver.observe(document.documentElement, { childList: true, subtree: true });

  return () => {
    iframeObserver.disconnect();
    for (const { iframe, onLoad } of iframeLoadListeners) {
      iframe.removeEventListener('load', onLoad);
    }
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
