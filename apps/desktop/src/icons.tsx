import type { ReactNode } from 'react';

export type IconName =
  | 'explorer'
  | 'search'
  | 'git'
  | 'play'
  | 'blocks'
  | 'settings'
  | 'chevronRight'
  | 'chevronDown'
  | 'folder'
  | 'folderOpen'
  | 'file'
  | 'close'
  | 'plus'
  | 'send'
  | 'stop'
  | 'undo'
  | 'sidebar'
  | 'panel'
  | 'terminal'
  | 'sparkle'
  | 'check'
  | 'alert'
  | 'refresh'
  | 'command'
  | 'diff'
  | 'code'
  | 'more'
  | 'arrowUp'
  | 'database'
  | 'branch'
  | 'list'
  | 'clock'
  | 'edit'
  | 'shield'
  | 'x'
  | 'reader'
  | 'user'
  | 'info';

const ICONS: Record<IconName, ReactNode> = {
  explorer: (
    <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="M15.5 15.5 21 21" />
    </>
  ),
  git: (
    <>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="9" r="2.2" />
      <path d="M6 7.2v9.6M18 11.2c0 4-4 4.8-8 4.8" />
    </>
  ),
  play: <path d="M7 5.2v13.6a.8.8 0 0 0 1.2.7l10.4-6.8a.8.8 0 0 0 0-1.4L8.2 4.5A.8.8 0 0 0 7 5.2z" />,
  blocks: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.4" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.4" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.4" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.4" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M18.5 5.5l-1.7 1.7M7.2 16.8l-1.7 1.7" />
    </>
  ),
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  folder: <path d="M3.5 7A2 2 0 0 1 5.5 5h4l2 2h7A2 2 0 0 1 20.5 9v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
  folderOpen: (
    <path d="M3.5 7A2 2 0 0 1 5.5 5h4l2 2h6.5A2 2 0 0 1 20 9v1.2H7.2a2 2 0 0 0-1.9 1.4L3.5 17zM3.9 17.4l1.9-5.4a1.5 1.5 0 0 1 1.4-1h13.2a1 1 0 0 1 .9 1.4l-1.9 5.3a2 2 0 0 1-1.9 1.3H5.2a1.4 1.4 0 0 1-1.3-1.6z" />
  ),
  file: (
    <>
      <path d="M6 3.5h7.5L18.5 8v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 20V5A1.5 1.5 0 0 1 6 3.5z" />
      <path d="M13.5 3.5V8h5" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  send: <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
  undo: <path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />,
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </>
  ),
  panel: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </>
  ),
  terminal: <path d="m4.5 7.5 4.5 4.5-4.5 4.5M11 17h8.5" />,
  sparkle: (
    <path
      d="M12 2.8l2 6 5.8 2-5.8 2-2 6-2-6-5.8-2 5.8-2z"
      fill="currentColor"
      stroke="none"
    />
  ),
  check: <path d="m5 12.5 4.5 4.5L19 6.5" />,
  alert: (
    <>
      <path d="M12 3.8 21 19.5H3z" />
      <path d="M12 9.5v4.5M12 16.8v.2" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.3-5.6" />
      <path d="M20 4.5v5h-5" />
    </>
  ),
  command: <path d="M9 7.5V6a2.5 2.5 0 1 0-2.5 2.5H18A2.5 2.5 0 1 0 15.5 6v12A2.5 2.5 0 1 0 18 15.5H6.5A2.5 2.5 0 1 0 9 18z" />,
  diff: (
    <>
      <path d="M7 4v16M17 4v16" />
      <path d="M3.5 8.5h7M10.5 15.5h7" />
    </>
  ),
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" />,
  edit: (
    <>
      <path d="M4 20h4l10.5-10.5-4-4L4 16z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.6 3.1 7.9 7.5 9.5 4.4-1.6 7.5-4.9 7.5-9.5V6z" />
      <path d="m8.8 12 2.2 2.2 4.2-4.4" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  arrowUp: <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />,
  database: (
    <>
      <ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" />
      <path d="M4.5 5.5v6c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8v-6M4.5 11.5v6c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8v-6" />
    </>
  ),
  branch: (
    <>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="9" r="2.2" />
      <path d="M6 7.2v9.6M18 11.2c0 4-4 4.8-8 4.8" />
    </>
  ),
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.2M4 12h.2M4 18h.2" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6 6 18" />,
  user: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M4.8 20a7.2 7.2 0 0 1 14.4 0" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.5M12 7.6v.2" />
    </>
  ),
  reader: (
    <>
      <circle cx="8" cy="13.5" r="3.4" />
      <circle cx="16" cy="13.5" r="3.4" />
      <path d="M11.4 13.5h1.2M4.8 12.4 6.6 7.5h1.6M19.2 12.4 17.4 7.5h-1.6" />
    </>
  ),
};

export function Icon({
  name,
  size = 16,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}
