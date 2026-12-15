import {
  AuthError,
  SESSION_TTL_MS,
  isSessionValid,
  pruneExpiredSessions,
  validatePassword,
  validateUsername,
  type AuthDatabase,
  type PublicAuthStatus,
} from '../domain/auth.ts';
import type { AuthRepository, PasswordHasher, TokenFactory } from './ports.ts';

export interface AuthResult {
  token: string;
  username: string;
  expiresAt: number;
}

/** 认证用例：首次注册本地账号、登录签发 30 天会话、登出与 token 校验。 */
export class AuthService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenFactory,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(): Promise<AuthDatabase> {
    return this.repository.load();
  }

  private async issueSession(db: AuthDatabase, username: string): Promise<AuthResult> {
    const now = this.now();
    const token = this.tokens.createToken();
    const expiresAt = now + SESSION_TTL_MS;
    const pruned = pruneExpiredSessions(db.sessions, now);
    db.sessions = pruned.sessions;
    db.sessions.push({
      tokenHash: this.tokens.hashToken(token),
      username,
      createdAt: now,
      expiresAt,
    });
    await this.repository.save(db);
    return { token, username, expiresAt };
  }

  async status(token?: string): Promise<PublicAuthStatus> {
    const db = await this.load();
    const username = token ? this.findSessionUser(db, token) : null;
    return {
      hasAccount: db.users.length > 0,
      authenticated: username !== null,
      username,
    };
  }

  async register(rawUsername: unknown, rawPassword: unknown): Promise<AuthResult> {
    const username = validateUsername(rawUsername);
    const password = validatePassword(rawPassword);
    const db = await this.load();
    if (db.users.length > 0) {
      throw new AuthError('已存在本地账号，请直接登录', 409);
    }
    const { salt, hash } = await this.hasher.hash(password);
    db.users.push({ username, salt, passwordHash: hash, createdAt: this.now() });
    return this.issueSession(db, username);
  }

  async login(rawUsername: unknown, rawPassword: unknown): Promise<AuthResult> {
    const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    if (username.length === 0 || password.length === 0) {
      throw new AuthError('请输入用户名和密码', 400);
    }
    const db = await this.load();
    const user = db.users.find((item) => item.username === username);
    if (!user) {
      throw new AuthError('用户名或密码错误', 401);
    }
    const ok = await this.hasher.verify(password, user.salt, user.passwordHash);
    if (!ok) {
      throw new AuthError('用户名或密码错误', 401);
    }
    return this.issueSession(db, user.username);
  }

  async logout(token?: string): Promise<void> {
    if (!token) return;
    const db = await this.load();
    const tokenHash = this.tokens.hashToken(token);
    const next = db.sessions.filter((session) => session.tokenHash !== tokenHash);
    if (next.length === db.sessions.length) return;
    const now = this.now();
    db.sessions = pruneExpiredSessions(next, now).sessions;
    await this.repository.save(db);
  }

  async authenticate(token?: string): Promise<string | null> {
    if (!token) return null;
    const db = await this.load();
    return this.findSessionUser(db, token);
  }

  private findSessionUser(db: AuthDatabase, token: string): string | null {
    const tokenHash = this.tokens.hashToken(token);
    const now = this.now();
    const session = db.sessions.find((item) => item.tokenHash === tokenHash);
    if (!session || !isSessionValid(session, now)) return null;
    return db.users.some((user) => user.username === session.username) ? session.username : null;
  }
}
