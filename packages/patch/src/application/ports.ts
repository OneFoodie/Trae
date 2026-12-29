import type {
  RawFileChange,
  ShadowRecordMeta,
  ShadowSnapshot,
  UndoAllResult,
  UndoPreview,
  UndoResult,
  UndoSetResult,
} from '../domain/patch-types.ts';

/** 应用端口：影子仓库（记录编辑前后快照并支持精确/批量/快照级撤销）。 */
export interface ShadowRepository {
  record(toolCallId: string, changes: RawFileChange[], meta?: ShadowRecordMeta): string | null;
  remove(checkpointId: string): void;
  undoLast(): UndoResult;
  undoAll(): UndoAllResult;
  /** 按归因标签查检查点 id（升序）。 */
  findByTag(tag: string): string[];
  /** 预演批量撤销：校验哈希与前后链，不写文件。 */
  previewUndo(checkpointIds: readonly string[]): UndoPreview;
  /** 批量撤销给定检查点集合：任一冲突则整体失败且不写任何文件。 */
  undoSet(checkpointIds: readonly string[]): UndoSetResult;
  /** 当前已记录的最大检查点序号（无检查点为 0）。 */
  currentSeq(): number;
  /** 计算 seq 处的工作区影子快照（含该序号之前的所有变更）。 */
  snapshotAt(seq: number): ShadowSnapshot;
  /** 预演恢复到 seq 快照点。 */
  previewRestoreSnapshot(seq: number): UndoPreview;
  /** 原子恢复到 seq 快照点（冲突则整体失败），并丢弃 seq 之后的检查点。 */
  restoreSnapshot(seq: number): UndoSetResult;
}

/** 应用端口：语法/AST 校验器。 */
export interface SyntaxValidatorPort {
  validate(relPath: string, content: string): Promise<string | null>;
}

export type AtomicFileWriter = (absPath: string, content: string) => void;
export type ContentHasher = (content: string) => string;
