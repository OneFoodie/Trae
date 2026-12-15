/** 工作区文件操作错误类型（纯领域定义）。 */
export class WorkspaceOpError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'WorkspaceOpError';
    this.status = status;
  }
}
