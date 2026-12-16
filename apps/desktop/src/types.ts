export interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface TodoItem {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface LoomEvent {
  seq?: number;
  sessionId?: string;
  type: string;
  ts?: number;
  // UI 投影按 type 读取字段；保持宽松结构以避免前端打包依赖 Node 侧包。
  data: Record<string, any>;
}

export interface TreeNode {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  children?: TreeNode[];
}

export interface SearchResult {
  path: string;
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  score: number;
  reason: string;
  text: string;
}

export interface StateResponse {
  sessionId: string;
  sessionTitle?: string;
  workspaceRoot: string | null;
  workspaceName?: string;
  needsWorkspace?: boolean;
  provider: string;
  providerStatus?: {
    provider: string;
    degraded: boolean;
    offline: boolean;
    message: string;
  };
  promptVersion?: string;
  roles?: Record<string, string>;
  sandbox: string;
  search: { vector: string; rerank: string | null; embedding: string };
  summaryModel: string | null;
  state: string;
  todo: TodoItem[];
  busy: boolean;
  canResume: boolean;
  vision?: boolean;
  events: LoomEvent[];
}

export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflict';

export interface GitFileChange {
  path: string;
  code: string;
  status: GitChangeStatus;
  staged: boolean;
  unstaged: boolean;
}

export interface GitStatusResponse {
  available: boolean;
  branch: string | null;
  files: GitFileChange[];
  error?: string;
}

export interface GitDiffResponse {
  path: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  titleSource?: 'default' | 'auto' | 'custom';
  createdAt: number;
  updatedAt: number;
  workspaceRoot: string;
  busy?: boolean;
}

export interface SessionsResponse {
  activeSessionId: string;
  sessions: SessionSummary[];
}
