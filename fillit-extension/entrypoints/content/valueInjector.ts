import type { FillableField } from '../../core/types';
import { isDropdownField } from './contextExtractor';

export function injectNativeValue(field: FillableField, value: string): boolean {
  if (!field.isConnected || field.matches(':disabled, [readonly]')) return false;
  const elemWin = field.ownerDocument?.defaultView || window;
  const prototype = field.tagName === 'INPUT'
    ? elemWin.HTMLInputElement.prototype
    : field.tagName === 'TEXTAREA'
      ? elemWin.HTMLTextAreaElement.prototype
      : elemWin.HTMLSelectElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (!setter) return false;
  if (field.tagName === 'SELECT' && !Array.from((field as HTMLSelectElement).options).some((option) => option.value === value)) return false;
  try {
    setter.call(field, value);
    if (field.value !== value) return false;
    const EventConstructor = field.ownerDocument.defaultView?.Event ?? Event;
    field.dispatchEvent(new EventConstructor('input', { bubbles: true, composed: true }));
    field.dispatchEvent(new EventConstructor('change', { bubbles: true, composed: true }));
    if (isDropdownField(field)) {
      const KeyboardEventConstructor = field.ownerDocument.defaultView?.KeyboardEvent ?? KeyboardEvent;
      field.dispatchEvent(new KeyboardEventConstructor('keydown', { key: 'Escape', bubbles: true, composed: true }));
      field.blur();
    }
    return true;
  } catch {
    return false;
  }
}

export function injectFileIntoElement(target: HTMLInputElement, file: File): boolean {
  if (!target.isConnected || target.type !== 'file' || target.disabled) return false;
  try {
    const elemWin = target.ownerDocument?.defaultView || window;
    const DataTransferCtor = elemWin.DataTransfer ?? DataTransfer;
    const EventCtor = elemWin.Event ?? Event;
    const DragEventCtor = elemWin.DragEvent ?? DragEvent;
    const dataTransfer = new DataTransferCtor();
    dataTransfer.items.add(file);
    target.files = dataTransfer.files;
    target.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new EventCtor('change', { bubbles: true, composed: true }));
    target.dispatchEvent(new DragEventCtor('drop', { bubbles: true, composed: true, dataTransfer }));
    return target.files?.length === 1 && target.files[0]?.name === file.name;
  } catch {
    return false;
  }
}
