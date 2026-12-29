export interface RawFileChange {
  path: string;
  beforeRaw: string | null;
  afterRaw: string | null;
  beforeHash: string;
  afterHash: string;
}

export interface UndoResult {
  restored: string[];
  skipped: string[];
  checkpointId?: string;
}

export interface UndoAllResult {
  restored: string[];
  skipped: string[];
  checkpoints: number;
}

/** 影子检查点归因元信息：tags 例如 `runId:nodeId:attempt`，用于工作流按节点精确回退。 */
export interface ShadowRecordMeta {
  tags?: string[];
  label?: string;
}

/** undoSet 结果：ok=false 表示存在冲突，本次操作未写入任何文件（原子失败）。 */
export interface UndoSetResult {
  ok: boolean;
  restored: string[];
  skipped: string[];
  conflicts: string[];
}

/** 批量撤销/快照恢复的预演结果：不写入文件，仅报告将恢复的文件与冲突文件。 */
export interface UndoPreview {
  ok: boolean;
  files: string[];
  conflicts: string[];
  checkpoints: number;
}

export interface ShadowSnapshotFile {
  path: string;
  /** 文件内容 blob 标识；null 表示该路径在快照点不存在。 */
  blob: string | null;
}

/** 某检查点序号处的工作区影子状态快照。 */
export interface ShadowSnapshot {
  seq: number;
  files: ShadowSnapshotFile[];
}
