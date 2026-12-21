'use client';

export interface ToastBannerProps {
  tone: 'info' | 'warning' | 'danger' | 'success';
  title: string;
  message: string;
  onDismiss?: () => void;
}

const TONE_SYMBOLS: Record<ToastBannerProps['tone'], string> = {
  info: 'ℹ',
  warning: '!',
  danger: '×',
  success: '✓',
};

export function ToastBanner({ tone, title, message, onDismiss }: ToastBannerProps) {
  const isUrgent = tone === 'danger';
  return (
    <div
      className={`banner banner-${tone}`}
      role={isUrgent ? 'alert' : 'status'}
      aria-live={isUrgent ? 'assertive' : 'polite'}
    >
      <div className="stack-sm">
        <strong>
          <span aria-hidden="true">{TONE_SYMBOLS[tone]} </span>
          {title}
        </strong>
        <span>{message}</span>
      </div>
      {onDismiss ? (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onDismiss}
          aria-label={`Bildirimi kapat: ${title}`}
        >
          Kapat
        </button>
      ) : null}
    </div>
  );
}
