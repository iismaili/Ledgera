import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const PATHS = {
  brand: ['M5 5l14 14', 'M19 5L5 19'],
  dashboard: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
  documents: [
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
    'M14 2v6h6',
    'M8 13h8',
    'M8 17h5',
  ],
  scan: [
    'M3 7V5a2 2 0 0 1 2-2h2',
    'M17 3h2a2 2 0 0 1 2 2v2',
    'M21 17v2a2 2 0 0 1-2 2h-2',
    'M7 21H5a2 2 0 0 1-2-2v-2',
    'M7 12h10',
  ],
  ledger: [
    'M4 19.5A2.5 2.5 0 0 1 6.5 17H20',
    'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
    'M8 7h8',
    'M8 11h6',
  ],
  accounts: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  export: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
  reports: ['M18 20V10', 'M12 20V4', 'M6 20v-6'],
  settings: [
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
  plus: ['M12 5v14', 'M5 12h14'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
  search: ['M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16z', 'M21 21l-4.35-4.35'],
  zoomIn: ['M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16z', 'M21 21l-4.35-4.35', 'M11 8v6', 'M8 11h6'],
  zoomOut: ['M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16z', 'M21 21l-4.35-4.35', 'M8 11h6'],
  rotate: ['M23 4v6h-6', 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10'],
  check: ['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4L12 14.01l-3-3'],
  trash: [
    'M3 6h18',
    'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    'M10 11v6',
    'M14 11v6',
    'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2',
  ],
  chevL: ['M15 18l-6-6 6-6'],
  chevR: ['M9 18l6-6-6-6'],
  menu: ['M3 6h18', 'M3 12h18', 'M3 18h18'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
} as const;

function SvgIcon({
  icon,
  size = 18,
  strokeWidth = 1.75,
  ...props
}: IconProps & { icon: keyof typeof PATHS }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...props}
    >
      {PATHS[icon].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export const BrandMarkIcon = (p: IconProps) => (
  <SvgIcon size={22} strokeWidth={2.2} {...p} icon="brand" />
);
export const DashboardIcon = (p: IconProps) => <SvgIcon {...p} icon="dashboard" />;
export const DocumentsIcon = (p: IconProps) => <SvgIcon {...p} icon="documents" />;
export const ScanReviewIcon = (p: IconProps) => <SvgIcon {...p} icon="scan" />;
export const LedgerIcon = (p: IconProps) => <SvgIcon {...p} icon="ledger" />;
export const AccountsIcon = (p: IconProps) => <SvgIcon {...p} icon="accounts" />;
export const ExportIcon = (p: IconProps) => <SvgIcon {...p} icon="export" />;
export const ReportsIcon = (p: IconProps) => <SvgIcon {...p} icon="reports" />;
export const SettingsIcon = (p: IconProps) => <SvgIcon {...p} icon="settings" />;
export const PlusIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="plus" />;
export const UploadIcon = (p: IconProps) => <SvgIcon size={20} {...p} icon="upload" />;
export const SearchIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="search" />;
export const ZoomInIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="zoomIn" />;
export const ZoomOutIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="zoomOut" />;
export const RotateIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="rotate" />;
export const CheckCircleIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="check" />;
export const TrashIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="trash" />;
export const ChevronLeftIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="chevL" />;
export const ChevronRightIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="chevR" />;
export const MenuIcon = (p: IconProps) => <SvgIcon size={20} {...p} icon="menu" />;
export const CloseIcon = (p: IconProps) => <SvgIcon size={16} {...p} icon="close" />;
