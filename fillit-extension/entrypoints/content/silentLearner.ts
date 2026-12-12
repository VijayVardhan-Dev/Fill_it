import type { FillableField, KnowledgeGraph } from '../../core/types';
import { asEligibleField, isUiEvent, observeAccessibleFrames } from './frameObserver';

function labelFor(field: FillableField): string {
  return field.getAttribute('aria-label') ||
    field.getAttribute('name') ||
    field.getAttribute('placeholder') ||
    field.id ||
    'Custom field';
}

export function watchSilentLearning(
  graph: KnowledgeGraph,
  uiRoot: HTMLElement,
  onUnknown: (field: FillableField, label: string, value: string) => void,
): () => void {
  const knownValues = new Set<string>();
  for (const persona of graph.personas) {
    for (const val of Object.values(persona.profile)) {
      const trimmed = val.trim();
      if (trimmed) knownValues.add(trimmed);
    }
  }
  for (const item of graph.learnedFields) {
    const trimmed = item.value.trim();
    if (trimmed) knownValues.add(trimmed);
  }

  const timers = new WeakMap<FillableField, number>();
  const activeTimerIds = new Set<number>();

  const onInput = (event: Event) => {
    if (isUiEvent(event, uiRoot)) return;
    const field = asEligibleField(event.composedPath()[0], { includeSelect: false });
    if (!field || !('value' in field) || !field.isConnected) return;
    const value = field.value.trim();
    if (!value || knownValues.has(value)) return;
    const label = labelFor(field);
    const previous = timers.get(field);
    if (previous !== undefined) {
      window.clearTimeout(previous);
      activeTimerIds.delete(previous);
    }
    const timerId = window.setTimeout(() => {
      activeTimerIds.delete(timerId);
      if (field.isConnected) onUnknown(field, label, value);
    }, 850);
    activeTimerIds.add(timerId);
    timers.set(field, timerId);
  };

  const stopFrames = observeAccessibleFrames((frameWindow) => {
    frameWindow.addEventListener('input', onInput, true);
    return () => {
      frameWindow.removeEventListener('input', onInput, true);
    };
  });

  return () => {
    stopFrames();
    for (const timerId of activeTimerIds) {
      window.clearTimeout(timerId);
    }
    activeTimerIds.clear();
  };
}
