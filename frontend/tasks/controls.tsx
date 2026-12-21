import type { ReactNode } from 'react';
import { labels, type TaskState } from './api';

export type Run = (operation: () => Promise<void>) => void;

interface ButtonProps {
  action: string;
  children: ReactNode;
  variant?: 'primary' | 'subtle' | 'danger-outline';
  disabled?: boolean;
  onClick: () => void;
}

export function Button({ action, children, variant, disabled, onClick }: ButtonProps) {
  return <button type="button" className={`btn small ${variant ?? ''}`} data-do={action}
    disabled={disabled} onClick={onClick}>{children}</button>;
}

export function Pill({ state }: { state: TaskState }) {
  return <span className="task-pill" data-status={state}>{labels[state] || state}</span>;
}

export function trapTab(container: HTMLElement, event: KeyboardEvent) {
  if (event.key !== 'Tab') return;
  const selector = 'button, input, select, textarea, summary, [tabindex="0"]';
  const targets = Array.from(container.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.matches(':disabled') && el.getClientRects().length);
  const first = targets[0];
  const last = targets.at(-1);
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

declare function confirmDialog(title: string, description: string, confirmText: string, danger?: boolean): Promise<boolean>;
declare function showDialog(options: {
  title: string; description: string; fields: { name: 'confirm'; label: string }[];
  confirmText: string; danger: boolean;
}): Promise<{ confirm: string } | null>;

let activeCancel: HTMLElement | null = null;

export function cancelConfirmation() {
  activeCancel?.click();
}

// The shared dialog lives outside the panel. Keep Escape and Tab on the topmost dialog.
async function dialogResult<T>(result: Promise<T>): Promise<T> {
  const dialog = document.getElementById('modal-dialog');
  const cancel = document.getElementById('dialog-cancel');
  if (!dialog || !cancel) return result;
  activeCancel = cancel;
  const previous = document.activeElement;
  const keydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.isComposing) cancel.click();
    trapTab(dialog, event);
    event.stopPropagation();
  };
  dialog.addEventListener('keydown', keydown);
  (dialog.querySelector('input') || cancel).focus();
  try {
    return await result;
  } finally {
    activeCancel = null;
    dialog.removeEventListener('keydown', keydown);
    if (previous instanceof HTMLElement && dialog.classList.contains('hidden')) previous.focus();
  }
}

export function confirmAction(title: string, description: string, label: string, danger = false) {
  return dialogResult(confirmDialog(title, description, label, danger));
}

export function confirmFinish(path: string, branch: string) {
  return dialogResult(showDialog({
    title: '确认移除工作树？', description: '仅移除 ' + path + '，保留本地分支和提交。',
    fields: [{ name: 'confirm', label: '输入分支名确认 ' + branch }],
    confirmText: '确认收尾', danger: true,
  }));
}
