export const MAX_TERMINAL_BUFFER_CHARS = 128 * 1024;
export const MAX_TERMINAL_INPUT_CHARS = 64 * 1024;

export interface TerminalInfo {
  sessionId: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
}

export type TerminalEvent =
  | { type: 'data'; data: string }
  | { type: 'exit'; exitCode: number };

export interface TerminalSubscribeResult {
  snapshot: string;
  running: boolean;
  exitCode: number | null;
  unsubscribe: () => void;
}
