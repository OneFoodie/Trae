export interface ReadTextResult {
  absPath: string;
  relPath: string;
  rawText: string;
  text: string;
  originalEol: '\n' | '\r\n';
  lines: string[];
  eolNormalized: boolean;
}

export interface WriteTextResult {
  absPath: string;
  relPath: string;
  bytes: number;
}

export interface RemoveFileResult {
  relPath: string;
}

export interface DirEntry {
  name: string;
  kind: 'file' | 'dir';
  relPath: string;
}

export interface WorkspaceFsOptions {
  caseInsensitive?: boolean;
  maxFileBytes?: number;
}

export class WorkspaceBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceBoundaryError';
  }
}

/** 领域端口：工作区文件访问契约，由 WorkspaceFS 适配器实现。 */
export interface Workspace {
  readonly root: string;
  readonly caseInsensitive: boolean;
  readonly maxFileBytes: number;
  normalizeInput(input: string): string;
  canonicalId(input: string): string;
  resolveExisting(input: string): Promise<string>;
  readText(input: string): Promise<ReadTextResult>;
  writeText(input: string, text: string): Promise<WriteTextResult>;
  /** 删除工作区内的普通文件（拒绝目录与符号链接，路径越界报错）。 */
  removeFile(input: string): Promise<RemoveFileResult>;
  listDir(input?: string): Promise<DirEntry[]>;
  walkFiles(input?: string): AsyncGenerator<string>;
}
