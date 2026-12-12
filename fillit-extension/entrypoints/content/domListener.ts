import type { FillableField } from '../../core/types';

export interface FieldInteractionHandlers {
  onField(field: FillableField, anchor?: HTMLElement): void;
  onFileField?(field: HTMLInputElement, anchor?: HTMLElement): void;
  onDismiss(): void;
}

export interface FieldTargetState {
  lastFocusedInput: FillableField | null;
  lastHoveredInput: FillableField | null;
}

const bypassedFileInputs = new WeakMap<HTMLInputElement, number>();

export function allowNativeFilePicker(input: HTMLInputElement): void {
  bypassedFileInputs.set(input, Date.now() + 500);
}

function isBypassed(input: HTMLInputElement): boolean {
  const until = bypassedFileInputs.get(input);
  if (!until) return false;
  if (Date.now() <= until) return true;
  bypassedFileInputs.delete(input);
  return false;
}

function isUiEvent(event: Event, uiRoot: HTMLElement): boolean {
  // composedPath still includes the shadow-tree nodes at the document boundary.
  return event.composedPath().includes(uiRoot);
}

function resolveFileTrigger(target: EventTarget | undefined): { input: HTMLInputElement; anchor: HTMLElement } | null {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return null;
  const element = target as HTMLElement;
  if (typeof element.matches !== 'function' || typeof element.closest !== 'function') return null;
  if (element.closest('[data-fillit-ui-root="true"]')) return null;

  if (element.tagName === 'INPUT' && (element as HTMLInputElement).type === 'file') {
    const input = element as HTMLInputElement;
    if (input.disabled) return null;
    return { input, anchor: input };
  }

  const label = element.closest('label');
  if (label?.control && label.control.tagName === 'INPUT' && (label.control as HTMLInputElement).type === 'file') {
    const input = label.control as HTMLInputElement;
    if (!input.disabled) return { input, anchor: label };
  }

  const dropzone = element.closest('[data-dropzone], .dropzone, [role="button"], button');
  if (dropzone && !dropzone.matches('input, textarea, select')) {
    const fileInputs = Array.from(dropzone.querySelectorAll<HTMLInputElement>('input[type="file"]'));
    if (fileInputs.length === 1 && !fileInputs[0]!.disabled) {
      return { input: fileInputs[0]!, anchor: dropzone as HTMLElement };
    }
    // Support the common React/Tailwind pattern: <div><button>Upload</button><input type="file" hidden /></div>
    const parent = dropzone.parentElement;
    if (parent && !parent.matches('form, main, section, body')) {
      const siblingInputs = Array.from(parent.querySelectorAll<HTMLInputElement>(':scope > input[type="file"]'));
      const hint = `${dropzone.textContent ?? ''} ${dropzone.getAttribute('aria-label') ?? ''} ${dropzone.className ?? ''}`;
      if (siblingInputs.length === 1 && !siblingInputs[0]!.disabled && /(upload|attach|choose|browse|drop|file|photo|resume|cv|document|pdf|image)/i.test(hint)) {
        return { input: siblingInputs[0]!, anchor: dropzone as HTMLElement };
      }
    }
  }

  return null;
}

function asEligibleField(target: EventTarget | undefined): FillableField | null {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return null;
  const element = target as HTMLElement;
  if (typeof element.matches !== 'function' || typeof element.closest !== 'function') return null;
  if (element.matches(':disabled, [readonly], [hidden], [aria-hidden="true"]')) return null;
  if (element.closest('[data-fillit-ui-root="true"]')) return null;

  if (element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') return element as FillableField;
  if (element.tagName !== 'INPUT') return null;

  if ((element as HTMLInputElement).type === 'file') return element as HTMLInputElement;
  const supportedTypes = new Set(['', 'text', 'email', 'tel', 'url', 'search', 'number', 'date']);
  return supportedTypes.has((element as HTMLInputElement).type.toLowerCase())
    ? element as FillableField
    : null;
}

/** Capture early so focusin and mousedown work consistently with SPA forms and accessible iframes. */
export function listenForFieldInteractions(
  uiRoot: HTMLElement,
  handlers: FieldInteractionHandlers,
  state: FieldTargetState,
): () => void {
  const onFocusIn = (event: FocusEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const rawTarget = event.composedPath()[0];
    const fileTrigger = resolveFileTrigger(rawTarget);
    if (fileTrigger) {
      if (isBypassed(fileTrigger.input)) return;
      handlers.onFileField?.(fileTrigger.input, fileTrigger.anchor);
      handlers.onField(fileTrigger.input, fileTrigger.anchor);
      return;
    }
    const field = asEligibleField(rawTarget);
    if (field) {
      state.lastFocusedInput = field;
      handlers.onField(field);
    } else {
      handlers.onDismiss();
    }
  };

  const onMouseDown = (event: MouseEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const rawTarget = event.composedPath()[0];
    const fileTrigger = resolveFileTrigger(rawTarget);
    if (fileTrigger) {
      if (isBypassed(fileTrigger.input)) return;
      event.preventDefault();
      event.stopPropagation();
      handlers.onFileField?.(fileTrigger.input, fileTrigger.anchor);
      handlers.onField(fileTrigger.input, fileTrigger.anchor);
      return;
    }
    const field = asEligibleField(rawTarget);
    if (field) handlers.onField(field);
    else handlers.onDismiss();
  };

  const onClick = (event: MouseEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const fileTrigger = resolveFileTrigger(event.composedPath()[0]);
    if (fileTrigger && !isBypassed(fileTrigger.input)) {
      // Prevent label->input click from popping open the OS dialog while FillIt File Bridge is triggered.
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onPointerOver = (event: PointerEvent) => {
    if (isUiEvent(event, uiRoot)) return;
    const field = asEligibleField(event.composedPath()[0]);
    if (field) state.lastHoveredInput = field;
  };

  const attachedWindows = new WeakSet<Window>();
  const attachedWindowList: Window[] = [];
  const attachToWindow = (frameWindow: Window) => {
    if (attachedWindows.has(frameWindow)) return;
    frameWindow.addEventListener('focusin', onFocusIn, true);
    frameWindow.addEventListener('mousedown', onMouseDown, true);
    frameWindow.addEventListener('click', onClick, true);
    frameWindow.addEventListener('pointerover', onPointerOver, true);
    attachedWindows.add(frameWindow);
    attachedWindowList.push(frameWindow);
  };

  const attachToAccessibleIframes = () => {
    for (const iframe of Array.from(document.querySelectorAll('iframe'))) {
      try {
        if (iframe.contentDocument && iframe.contentWindow) attachToWindow(iframe.contentWindow);
      } catch {
        // Cross-origin frames are intentionally ignored.
      }
    }
  };

  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('click', onClick, true);
  attachToWindow(window);
  attachToAccessibleIframes();

  const iframeObserver = new MutationObserver(attachToAccessibleIframes);
  iframeObserver.observe(document.documentElement, { childList: true, subtree: true });

  return () => {
    iframeObserver.disconnect();
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('click', onClick, true);
    for (const frameWindow of attachedWindowList) {
      frameWindow.removeEventListener('focusin', onFocusIn, true);
      frameWindow.removeEventListener('mousedown', onMouseDown, true);
      frameWindow.removeEventListener('click', onClick, true);
      frameWindow.removeEventListener('pointerover', onPointerOver, true);
    }
  };
}
