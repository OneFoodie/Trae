import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';

export interface PromptDialogOptions {
  title: string;
  label?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmText?: string;
  cancelText?: string;
  validate?: (value: string) => string | null;
}

export interface ConfirmDialogOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

type DialogState =
  | {
      kind: 'prompt';
      title: string;
      label?: string;
      defaultValue: string;
      placeholder?: string;
      confirmText: string;
      cancelText: string;
      validate?: (value: string) => string | null;
      resolve: (value: string | null) => void;
    }
  | {
      kind: 'confirm';
      title: string;
      message?: string;
      confirmText: string;
      cancelText: string;
      danger?: boolean;
      resolve: (value: boolean) => void;
    };

let dialogHandler: ((state: DialogState) => void) | null = null;

/** 应用内输入弹窗（替代在 Tauri WebView 中不可用的 window.prompt）。 */
export function promptDialog(options: PromptDialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    if (!dialogHandler) {
      resolve(null);
      return;
    }
    dialogHandler({
      kind: 'prompt',
      title: options.title,
      ...(options.label ? { label: options.label } : {}),
      defaultValue: options.defaultValue ?? '',
      ...(options.placeholder ? { placeholder: options.placeholder } : {}),
      confirmText: options.confirmText ?? '确定',
      cancelText: options.cancelText ?? '取消',
      ...(options.validate ? { validate: options.validate } : {}),
      resolve,
    });
  });
}

/** 应用内确认弹窗（替代在 Tauri WebView 中不可用的 window.confirm）。 */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    if (!dialogHandler) {
      resolve(false);
      return;
    }
    dialogHandler({
      kind: 'confirm',
      title: options.title,
      ...(options.message ? { message: options.message } : {}),
      confirmText: options.confirmText ?? '确定',
      cancelText: options.cancelText ?? '取消',
      ...(options.danger ? { danger: options.danger } : {}),
      resolve,
    });
  });
}

function settle(state: DialogState, confirmed: boolean): void {
  if (state.kind === 'prompt') state.resolve(confirmed ? state.defaultValue : null);
  else state.resolve(confirmed);
}

/** 挂载在应用根部的弹窗宿主；全局同一时间仅显示一个弹窗。 */
export function AppDialogHost() {
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<DialogState | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  dialogRef.current = dialog;

  useEffect(() => {
    dialogHandler = (next) => {
      const current = dialogRef.current;
      if (current) settle(current, false);
      setValue(next.kind === 'prompt' ? next.defaultValue : '');
      setError(null);
      setDialog(next);
      if (next.kind === 'prompt') {
        window.setTimeout(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        }, 30);
      }
    };
    return () => {
      dialogHandler = null;
      const current = dialogRef.current;
      if (current) settle(current, false);
    };
  }, []);

  useEffect(() => {
    if (!dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dialog]);

  if (!dialog) return null;

  function cancel(): void {
    const current = dialogRef.current;
    if (!current) return;
    setDialog(null);
    dialogRef.current = null;
    settle(current, false);
  }

  function confirm(): void {
    const current = dialogRef.current;
    if (!current) return;
    if (current.kind === 'prompt') {
      const validation = current.validate?.(value) ?? null;
      if (validation) {
        setError(validation);
        return;
      }
      setDialog(null);
      dialogRef.current = null;
      current.resolve(value);
      return;
    }
    setDialog(null);
    dialogRef.current = null;
    current.resolve(true);
  }

  return (
    <div
      className="app-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <div className="app-dialog" role="dialog" aria-modal="true" aria-label={dialog.title}>
        <div className="app-dialog-head">
          <span className="app-dialog-title">
            <Icon name={dialog.kind === 'confirm' && dialog.danger ? 'alert' : 'edit'} size={13} />
            {dialog.title}
          </span>
          <button type="button" className="icon-btn tiny" onClick={cancel} title="关闭">
            <Icon name="close" size={12} />
          </button>
        </div>
        <div className="app-dialog-body">
          {dialog.kind === 'prompt' ? (
            <label className="app-dialog-field">
              {dialog.label && <span>{dialog.label}</span>}
              <input
                ref={inputRef}
                type="text"
                value={value}
                placeholder={dialog.placeholder ?? ''}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setValue(event.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    confirm();
                  }
                }}
              />
            </label>
          ) : (
            dialog.message && <div className="app-dialog-message">{dialog.message}</div>
          )}
          {error && <div className="app-dialog-error">{error}</div>}
        </div>
        <div className="app-dialog-foot">
          <button type="button" className="ghost-sm" onClick={cancel}>
            {dialog.cancelText}
          </button>
          <button
            type="button"
            className={dialog.kind === 'confirm' && dialog.danger ? 'btn-primary sm danger' : 'btn-primary sm'}
            onClick={confirm}
          >
            {dialog.confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
