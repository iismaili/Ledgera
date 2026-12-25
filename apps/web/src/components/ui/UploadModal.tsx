'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useWorkspace } from '../../lib/workspace-context';
import { CloseIcon, UploadIcon } from './Icons';

export function UploadModal() {
  const router = useRouter();
  const { uploadModalOpen, setUploadModalOpen, uploadFiles } = useWorkspace();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();

  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<readonly string[]>([]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (uploadModalOpen && !dialog.open) {
      setErrors([]);
      dialog.showModal();
    } else if (!uploadModalOpen && dialog.open) {
      dialog.close();
    }
  }, [uploadModalOpen]);

  async function processFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setBusy(true);
    setErrors([]);
    try {
      const outcome = await uploadFiles(Array.from(fileList));
      if (outcome.errors.length > 0) {
        setErrors(outcome.errors);
      }
      if (outcome.added.length > 0 && outcome.errors.length === 0) {
        const first = outcome.added[0];
        setUploadModalOpen(false);
        if (first) {
          router.push(`/review?id=${encodeURIComponent(first.id)}`);
        }
      }
    } finally {
      setBusy(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    void processFiles(event.target.files);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    void processFiles(event.dataTransfer.files);
  }

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-labelledby={titleId}
      onClose={() => setUploadModalOpen(false)}
    >
      <div className="dialog-body">
        <div className="row-between">
          <h2 id={titleId} className="dialog-title">
            Yeni Belge Yükle
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Kapat"
            onClick={() => setUploadModalOpen(false)}
          >
            <CloseIcon />
          </button>
        </div>

        <div
          className={dragging ? 'dropzone dropzone-active' : 'dropzone'}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
        >
          <div className="empty-state-icon">
            <UploadIcon size={22} />
          </div>
          <div className="stack-xs">
            <span className="font-semibold text-sm">
              {busy
                ? 'Belge analiz ediliyor (OCR)...'
                : 'Fatura veya belge seçin ya da buraya sürükleyin'}
            </span>
            <span className="text-xs muted">
              UBL-TR XML (e-Fatura / e-Arşiv), PDF, JPG, PNG veya WebP · Maks. 20 MB
            </span>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            className="visually-hidden"
            accept=".xml,.pdf,.jpg,.jpeg,.png,.webp"
            multiple
            onChange={handleChange}
          />
        </div>

        {errors.length > 0 ? (
          <div className="banner banner-danger" role="alert">
            <div className="stack-xs">
              {errors.map((err) => (
                <span key={err}>{err}</span>
              ))}
            </div>
          </div>
        ) : null}

        <div className="dialog-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setUploadModalOpen(false)}
          >
            Vazgeç
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            Dosya Seç
          </button>
        </div>
      </div>
    </dialog>
  );
}
