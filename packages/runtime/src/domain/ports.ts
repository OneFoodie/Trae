import type {
  AnyLoomEvent,
  ArtifactRef,
  EventMap,
  EventType,
  LoomEvent,
} from '@loom/protocol';

/** 领域/应用端口：事件日志持久化。 */
export interface EventStore {
  append(event: AnyLoomEvent): void;
  replay(sinceSeq?: number): AnyLoomEvent[];
  close(): void | Promise<void>;
}

/** 应用端口：进程内有序事件总线，供运行时发布事件与外部订阅。 */
export interface RuntimeEventBus {
  append<T extends EventType>(sessionId: string, type: T, data: EventMap[T]): LoomEvent<T>;
  subscribe(listener: (event: AnyLoomEvent) => void): () => void;
  replay(sinceSeq?: number): readonly AnyLoomEvent[];
  all(): readonly AnyLoomEvent[];
  readonly lastSeq: number;
  close(): Promise<void>;
}

/** 应用端口：大块工具输出外置存储。 */
export interface ArtifactRepository {
  put(text: string, kind?: string): ArtifactRef;
  get(id: string): string | undefined;
  has(id: string): boolean;
}

export interface TraceMeta {
  sessionId: string;
  model: string;
  platform?: string;
  sandboxTier?: string;
  mode?: string;
  traceId?: string;
}

/** 应用端口：任务 trace 记录（由基础设施层输出 JSONL/OTel）。 */
export interface TraceRecorder {
  record(events: readonly AnyLoomEvent[], meta: TraceMeta): void;
}
