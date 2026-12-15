import type { RawFileChange, UndoAllResult, UndoResult } from '../domain/patch-types.ts';

/** 应用端口：影子仓库（记录编辑前后快照并支持精确撤销）。 */
export interface ShadowRepository {
  record(toolCallId: string, changes: RawFileChange[]): string | null;
  remove(checkpointId: string): void;
  undoLast(): UndoResult;
  undoAll(): UndoAllResult;
}

/** 应用端口：语法/AST 校验器。 */
export interface SyntaxValidatorPort {
  validate(relPath: string, content: string): Promise<string | null>;
}

export type AtomicFileWriter = (absPath: string, content: string) => void;
export type ContentHasher = (content: string) => string;
