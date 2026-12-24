import type { ChartAccount } from '../../lib/workspace-types';

export function AccountSelect({
  id,
  ariaLabel,
  className = 'select',
  value,
  disabled,
  accounts,
  includeAllLabel,
  onChange,
}: {
  id?: string;
  ariaLabel?: string;
  className?: string;
  value: string;
  disabled?: boolean;
  accounts: readonly ChartAccount[];
  includeAllLabel?: string;
  onChange: (value: string) => void;
}) {
  return (
    <select
      id={id}
      aria-label={ariaLabel}
      className={className}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {includeAllLabel ? <option value="all">{includeAllLabel}</option> : null}
      {accounts.map((acc) => (
        <option key={acc.code} value={acc.code}>
          {acc.code} · {acc.name}
        </option>
      ))}
    </select>
  );
}
