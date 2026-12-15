/** 目录浏览与工作区切换的领域类型（纯规则，不涉及文件系统 IO）。 */

export interface FsDirectoryEntry {
  name: string;
  path: string;
}

export interface FsListing {
  roots: string[];
  path: string | null;
  parent: string | null;
  entries: FsDirectoryEntry[];
}

export class FsAccessError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'FsAccessError';
    this.status = status;
  }
}
