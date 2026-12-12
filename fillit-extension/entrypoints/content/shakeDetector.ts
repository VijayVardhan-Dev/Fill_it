import type { FillableField } from '../../core/types';
import type { FieldTargetState } from './domListener';

interface ShakeDetectorOptions {
  onAsk(field: FillableField): void;
  fieldState: FieldTargetState;
  uiRoot: HTMLElement;
}

function fieldFromTarget(target: EventTarget | undefined): FillableField | null {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return null;
  const element = target as HTMLElement;
  if (typeof element.closest !== 'function') return null;
  const candidate = element.closest('input, textarea, select');
  if (!candidate || candidate.matches(':disabled, [readonly], [hidden]')) return null;
  if (candidate.tagName === 'INPUT' && !['', 'text', 'email', 'tel', 'url', 'search', 'number', 'date'].includes((candidate as HTMLInputElement).type)) return null;
  return candidate as FillableField;
}

export function listenForShakeToAsk({ onAsk, fieldState, uiRoot }: ShakeDetectorOptions): () => void {
  let lastX = 0;
  let lastTime = 0;
  let lastDirection = 0;
  let reversals = 0;
  let lastAsk = 0;
  const onPointerMove = (event: PointerEvent) => {
    if (event.composedPath().includes(uiRoot)) return;
    const field = fieldFromTarget(event.composedPath()[0]);
    if (!field) {
      reversals = 0;
      return;
    }
    const now = performance.now();
    const dt = now - lastTime;
    const velocity = dt > 0 ? (event.clientX - lastX) / dt : 0;
    const direction = Math.sign(velocity);
    if (Math.abs(velocity) > 0.55 && direction && lastDirection && direction !== lastDirection) reversals += 1;
    else if (dt > 180) reversals = 0;
    if (reversals >= 3 && now - lastAsk > 700) {
      lastAsk = now;
      reversals = 0;
      onAsk(field);
    }
    lastX = event.clientX;
    lastTime = now;
    lastDirection = direction || lastDirection;
  };
  const resolveDeepActiveInput = (ownerWindow: Window): FillableField | null => {
    let active: Element | null = ownerWindow.document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active?.tagName === 'IFRAME') {
      try {
        const frame = active as HTMLIFrameElement;
        return frame.contentWindow ? resolveDeepActiveInput(frame.contentWindow) : null;
      } catch {
        return null;
      }
    }
    return fieldFromTarget(active ?? undefined);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const isAltSlash = event.altKey &&
      (event.code === 'Slash' || event.code === 'IntlRo' || event.key === '/' || event.key === '?' || event.key === '÷');
    if (!isAltSlash) return;
    const activeTarget = resolveDeepActiveInput(event.view ?? window) ||
      fieldState.lastFocusedInput ||
      fieldState.lastHoveredInput;
    if (!activeTarget) return;
    event.preventDefault();
    event.stopPropagation();
    onAsk(activeTarget);
  };
  const attachedWindows = new WeakSet<Window>();
  const attachedWindowList: Window[] = [];
  const attachToWindow = (frameWindow: Window) => {
    if (attachedWindows.has(frameWindow)) return;
    frameWindow.addEventListener('pointermove', onPointerMove, true);
    frameWindow.addEventListener('keydown', onKeyDown, true);
    attachedWindows.add(frameWindow);
    attachedWindowList.push(frameWindow);
  };
  const attachToAccessibleIframes = () => {
    for (const iframe of Array.from(document.querySelectorAll('iframe'))) {
      try {
        if (iframe.contentDocument && iframe.contentWindow) attachToWindow(iframe.contentWindow);
      } catch {
        // Cross-origin frames have their own content script instance.
      }
    }
  };
  attachToWindow(window);
  attachToAccessibleIframes();
  const iframeObserver = new MutationObserver(attachToAccessibleIframes);
  iframeObserver.observe(document.documentElement, { childList: true, subtree: true });
  return () => {
    iframeObserver.disconnect();
    for (const frameWindow of attachedWindowList) {
      frameWindow.removeEventListener('pointermove', onPointerMove, true);
      frameWindow.removeEventListener('keydown', onKeyDown, true);
    }
  };
}
