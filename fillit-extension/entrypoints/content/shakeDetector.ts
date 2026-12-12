import type { FillableField } from '../../core/types';
import type { FieldTargetState } from './domListener';
import { asEligibleField, isUiEvent, observeAccessibleFrames } from './frameObserver';

interface ShakeDetectorOptions {
  onAsk(field: FillableField): void;
  fieldState: FieldTargetState;
  uiRoot: HTMLElement;
}

export function listenForShakeToAsk({ onAsk, fieldState, uiRoot }: ShakeDetectorOptions): () => void {
  let lastField: FillableField | null = null;
  let lastX = 0;
  let lastTime = 0;
  let lastDirection = 0;
  let reversals = 0;
  let lastAsk = 0;

  const onPointerMove = (event: PointerEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const field = asEligibleField(event.composedPath()[0], { closest: true });
    if (!field) {
      lastField = null;
      reversals = 0;
      return;
    }
    if (field !== lastField) {
      lastField = field;
      reversals = 0;
      lastDirection = 0;
      lastX = event.clientX;
      lastTime = performance.now();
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
    return asEligibleField(active ?? undefined, { closest: true });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const isAltSlash = event.altKey &&
      (event.code === 'Slash' || event.code === 'IntlRo' || event.key === '/' || event.key === '?' || event.key === '÷');
    if (!isAltSlash) return;
    const activeTarget = resolveDeepActiveInput(event.view ?? window) ||
      fieldState.lastFocusedInput ||
      fieldState.lastHoveredInput;
    if (!activeTarget || (activeTarget.tagName === 'INPUT' && (activeTarget as HTMLInputElement).type === 'file')) return;
    event.preventDefault();
    event.stopPropagation();
    onAsk(activeTarget);
  };

  return observeAccessibleFrames((frameWindow) => {
    frameWindow.addEventListener('pointermove', onPointerMove, true);
    frameWindow.addEventListener('keydown', onKeyDown, true);
    return () => {
      frameWindow.removeEventListener('pointermove', onPointerMove, true);
      frameWindow.removeEventListener('keydown', onKeyDown, true);
    };
  });
}
