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
