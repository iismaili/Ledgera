'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  confirmLabel: string;
  cancelLabel?: string;
  confirmTone?: 'primary' | 'danger';
  children: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Native <dialog> tabanlı erişilebilir modal onay bileşeni.
 * Modern Web Guidance kuralları: showModal(), manuel role/aria-modal/focus-trap yok,
 * kapatmada returnValue sıfırlama ve güvenli aksiyonda başlangıç odağı.
 */
export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  cancelLabel = 'Vazgeç',
  confirmTone = 'primary',
  children,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
      cancelBtnRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
      dialog.returnValue = '';
    }
  }, [open]);

  function handleClose() {
    const dialog = dialogRef.current;
    const result = dialog?.returnValue ?? '';
    if (dialog) {
      dialog.returnValue = '';
    }
    if (result === 'confirm') {
      onConfirm();
    } else {
      onCancel();
    }
  }

  return (
    <dialog ref={dialogRef} className="app-dialog" aria-labelledby={titleId} onClose={handleClose}>
      <div className="dialog-body">
        <h1 id={titleId} className="dialog-title">
          {title}
        </h1>
        <div className="stack-sm text-sm">{children}</div>
        <form method="dialog" className="dialog-actions">
          <button
            ref={cancelBtnRef}
            type="submit"
            value="cancel"
            className="btn btn-secondary"
            autoFocus
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            value="confirm"
            className={confirmTone === 'danger' ? 'btn btn-danger' : 'btn btn-primary'}
          >
            {confirmLabel}
          </button>
        </form>
      </div>
    </dialog>
  );
}
