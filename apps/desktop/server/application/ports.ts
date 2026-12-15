import type { AnyLoomEvent } from '@loom/protocol';
import type { AuthDatabase } from '../domain/auth.ts';
import type { PartialSettings } from '../domain/settings.ts';
import type { SessionMeta } from '../domain/sessions.ts';
import type {
  TerminalEvent,
  TerminalInfo,
  TerminalSubscribeResult,
} from '../domain/terminal.ts';

/** 应用端口：本地账号与会话持久化。 */
export interface AuthRepository {
  load(): Promise<AuthDatabase>;
  save(db: AuthDatabase): Promise<void>;
}

/** 应用端口：密码哈希与校验（由基础设施层提供加盐慢哈希实现）。 */
export interface PasswordHasher {
  hash(password: string): Promise<{ salt: string; hash: string }>;
  verify(password: string, salt: string, hash: string): Promise<boolean>;
}

/** 应用端口：会话 token 生成与摘要（落盘只保存哈希）。 */
export interface TokenFactory {
  createToken(): string;
  hashToken(token: string): string;
}

/** 应用端口：设置持久化由基础设施层实现（文件/内存/远端配置中心均可替换）。 */
export interface SettingsRepository {
  load(onError?: (err: unknown) => void): Promise<PartialSettings>;
  write(settings: PartialSettings): Promise<void>;
}

/** 应用端口：项目记忆文件存储（.loom/memory.md）。 */
export interface MemoryRepository {
  read(): Promise<string>;
  write(content: string): Promise<void>;
  remove(): Promise<void>;
}

/** 应用端口：会话元数据与事件流仓储。 */
export interface SessionRepository {
  list(workspaceRoot?: string): Promise<SessionMeta[]>;
  get(id: string, options?: { warn?: boolean }): Promise<SessionMeta | null>;
  create(input: { workspaceRoot: string; title?: string; id?: string }): Promise<SessionMeta>;
  save(meta: SessionMeta): Promise<void>;
  remove(id: string): Promise<boolean>;
  readEvents(id: string): Promise<AnyLoomEvent[]>;
  eventsPathFor(id: string): string;
}

/** 应用端口：终端会话管理（底层由 node-pty 适配器实现）。 */
export interface TerminalPort {
  start(options?: { cols?: unknown; rows?: unknown }): TerminalInfo;
  restart(options?: { cols?: unknown; rows?: unknown }): TerminalInfo;
  write(data: string): boolean;
  resize(cols: unknown, rows: unknown): { cols: number; rows: number } | null;
  subscribe(
    sessionId: string,
    listener: (event: TerminalEvent) => void,
  ): TerminalSubscribeResult | null;
  dispose(): void;
}
