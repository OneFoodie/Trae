/** 本地账号与登录会话的纯规则与类型（不依赖 Node IO）。 */

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const USERNAME_MIN_LENGTH = 2;
export const USERNAME_MAX_LENGTH = 32;
export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 64;

const USERNAME_PATTERN = /^[\w.\-\u4e00-\u9fa5]+$/;

export interface AuthUser {
  username: string;
  salt: string;
  passwordHash: string;
  createdAt: number;
}

export interface AuthSession {
  tokenHash: string;
  username: string;
  createdAt: number;
  expiresAt: number;
}

export interface AuthDatabase {
  users: AuthUser[];
  sessions: AuthSession[];
}

export interface PublicAuthStatus {
  hasAccount: boolean;
  authenticated: boolean;
  username: string | null;
}

export class AuthError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

export function emptyAuthDatabase(): AuthDatabase {
  return { users: [], sessions: [] };
}

export function validateUsername(raw: unknown): string {
  const username = typeof raw === 'string' ? raw.trim() : '';
  if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    throw new AuthError(`用户名长度需为 ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} 个字符`);
  }
  if (!USERNAME_PATTERN.test(username)) {
    throw new AuthError('用户名只能包含字母、数字、下划线、点、连字符或中文');
  }
  return username;
}

export function validatePassword(raw: unknown): string {
  const password = typeof raw === 'string' ? raw : '';
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError(`密码长度需为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 个字符`);
  }
  return password;
}

/** 清理过期会话，返回剩余会话与是否发生变化。 */
export function pruneExpiredSessions(
  sessions: readonly AuthSession[],
  now: number,
): { sessions: AuthSession[]; changed: boolean } {
  const active = sessions.filter((session) => session.expiresAt > now);
  return { sessions: active, changed: active.length !== sessions.length };
}

export function isSessionValid(session: AuthSession, now: number): boolean {
  return session.expiresAt > now;
}

export function normalizeAuthDatabase(raw: unknown): AuthDatabase {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyAuthDatabase();
  const record = raw as { users?: unknown; sessions?: unknown };
  const users: AuthUser[] = [];
  if (Array.isArray(record.users)) {
    for (const item of record.users) {
      if (item === null || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (
        typeof row.username === 'string' &&
        typeof row.salt === 'string' &&
        typeof row.passwordHash === 'string'
      ) {
        users.push({
          username: row.username,
          salt: row.salt,
          passwordHash: row.passwordHash,
          createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
        });
      }
    }
  }
  const sessions: AuthSession[] = [];
  if (Array.isArray(record.sessions)) {
    for (const item of record.sessions) {
      if (item === null || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (
        typeof row.tokenHash === 'string' &&
        typeof row.username === 'string' &&
        typeof row.expiresAt === 'number'
      ) {
        sessions.push({
          tokenHash: row.tokenHash,
          username: row.username,
          createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
          expiresAt: row.expiresAt,
        });
      }
    }
  }
  return { users, sessions };
}
