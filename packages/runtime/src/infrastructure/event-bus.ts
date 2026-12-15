import type { AnyLoomEvent, EventMap, EventType, LoomEvent } from '@loom/protocol';
import type { EventStore, RuntimeEventBus } from '../domain/ports.ts';

export type EventListener = (event: AnyLoomEvent) => void;

export interface EventBusOptions {
  /** 内存中保留的最近事件数上限；更早事件仍可通过 store 回放。 */
  maxEvents?: number;
  store?: EventStore;
  onStoreError?: (err: unknown) => void;
}

const DEFAULT_MAX_EVENTS = 2000;

/** L4 Event Bus：有序、只追加、可按 seq 回放；内存保留有界，可选持久化。 */
export class EventBus implements RuntimeEventBus {
  private readonly events: AnyLoomEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private readonly maxEvents: number;
  private readonly store?: EventStore;
  private readonly onStoreError: (err: unknown) => void;
  private seq = 0;

  constructor(opts: EventBusOptions = {}) {
    this.maxEvents = Math.max(1, opts.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.store = opts.store;
    this.onStoreError =
      opts.onStoreError ??
      ((err) => {
        console.error('[loom] event store append failed:', err);
      });
    if (this.store) {
      const existing = this.store.replay(0);
      const last = existing.at(-1);
      if (last) this.seq = Math.max(this.seq, last.seq);
      // 恢复最近事件到内存，供历史会话回放（仍受 maxEvents 上限约束）。
      if (existing.length > 0) {
        this.events.push(...existing.slice(-this.maxEvents));
      }
    }
  }

  append<T extends EventType>(sessionId: string, type: T, data: EventMap[T]): LoomEvent<T> {
    const seq = ++this.seq;
    const event = { seq, sessionId, type, data, ts: Date.now() } as unknown as LoomEvent<T>;
    const stored = event as unknown as AnyLoomEvent;
    this.events.push(stored);
    while (this.events.length > this.maxEvents) this.events.shift();
    if (this.store) {
      try {
        this.store.append(stored);
      } catch (err) {
        this.onStoreError(err);
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(stored);
      } catch (err) {
        console.error('[loom] event listener failed:', err);
      }
    }
    return event;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  replay(sinceSeq = 0): readonly AnyLoomEvent[] {
    if (this.store) return this.store.replay(sinceSeq);
    return this.events.filter((event) => event.seq > sinceSeq);
  }

  /** 仅返回内存中保留的最近事件。 */
  all(): readonly AnyLoomEvent[] {
    return this.events;
  }

  get lastSeq(): number {
    return this.seq;
  }

  async close(): Promise<void> {
    await this.store?.close();
  }
}
