import { createElement, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import {trapTab} from '../runtime/focus';
import { t } from '../runtime/i18n.ts';
export {trapTab};
import { labels, type TaskState } from './api';

export type Run = (operation: () => Promise<void>) => void;

function onLanguageChange(render: () => void) {
  window.addEventListener('cmux-language-change', render);
  return () => window.removeEventListener('cmux-language-change', render);
}

// Subscribe without remounting the panel or dropping unsaved form state.
export function useLanguage() {
  return useSyncExternalStore(onLanguageChange, () => document.documentElement.lang);
}

export function Icon({ name }: { name: string }) {
  return <svg className="icon" aria-hidden="true"><use href={`#i-${name}`} /></svg>;
}

// The native picker copies the selected option here so long names can be ellipsized.
export function SelectCaption() {
  const caption = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // Chromium refreshes the copy on selection changes, but not on label or locale changes.
    const node = caption.current;
    const label = node?.closest('select')?.selectedOptions[0]?.label;
    if (node && label !== undefined && node.textContent !== label) node.textContent = label;
  });
  if (!CSS.supports('appearance: base-select')) return null;
  return <button type="button" tabIndex={-1}>{createElement('selectedcontent', { ref: caption })}</button>;
}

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
type DialogText = () => readonly [title: string, description: string, confirm: string, field?: string];

async function dialogResult<T>(result: Promise<T>, text: DialogText): Promise<T> {
  const dialog = document.getElementById('modal-dialog');
  const cancel = document.getElementById('dialog-cancel');
  if (!dialog || !cancel) return result;
  activeCancel = cancel;
  const unsubscribe = onLanguageChange(() => {
    const [title, description, confirm, field] = text();
    dialog.querySelector('#dialog-title')!.textContent = title;
    dialog.querySelector('#dialog-desc')!.textContent = description;
    dialog.querySelector('#dialog-confirm')!.textContent = confirm;
    cancel.textContent = t('取消', 'Cancel');
    if (field) dialog.querySelector('.dialog-field span')!.textContent = field;
  });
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
    unsubscribe();
    activeCancel = null;
    dialog.removeEventListener('keydown', keydown);
    if (previous instanceof HTMLElement && dialog.classList.contains('hidden')) previous.focus();
  }
}

export function confirmAction(text: () => [title: string, description: string, confirm: string], danger = false) {
  return dialogResult(confirmDialog(...text(), danger), text);
}

export function confirmFinish(path: string, branch: string) {
  const text = () => [
    t('确认移除工作树？', 'Remove this worktree?'),
    t('仅移除 ' + path + '，保留本地分支和提交。', 'Remove only ' + path + ' and keep the local branch and commits.'),
    t('确认收尾', 'Remove worktree'),
    t('输入分支名确认 ' + branch, 'Type the branch name to confirm ' + branch),
  ] as const;
  const [title, description, confirmText, label] = text();
  return dialogResult(showDialog({
    title, description, fields: [{ name: 'confirm', label }], confirmText, danger: true,
  }), text);
}
