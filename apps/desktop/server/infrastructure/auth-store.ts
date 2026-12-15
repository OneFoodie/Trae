import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { emptyAuthDatabase, normalizeAuthDatabase, type AuthDatabase } from '../domain/auth.ts';
import type { AuthRepository, PasswordHasher, TokenFactory } from '../application/ports.ts';

const scrypt = promisify(scryptCallback);
const SCRYPT_KEY_LENGTH = 64;

async function writeJsonAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** 文件系统账号仓储：原子写入且权限收紧为 0600；写入串行化避免并发覆盖。 */
export class FileAuthRepository implements AuthRepository {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly filePath: string) {}

  async load(): Promise<AuthDatabase> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyAuthDatabase();
      console.warn('[ui][auth] 读取账号文件失败:', err instanceof Error ? err.message : String(err));
      return emptyAuthDatabase();
    }
    try {
      return normalizeAuthDatabase(JSON.parse(raw));
    } catch (err) {
      console.warn('[ui][auth] 解析账号文件失败，已忽略:', err instanceof Error ? err.message : String(err));
      return emptyAuthDatabase();
    }
  }

  async save(db: AuthDatabase): Promise<void> {
    const snapshot = JSON.stringify(db, null, 2);
    this.writeChain = this.writeChain
      .then(() => writeJsonAtomic(this.filePath, `${snapshot}\n`))
      .catch((err) => {
        console.error('[ui][auth] 保存账号文件失败:', err instanceof Error ? err.message : String(err));
        throw err;
      });
    await this.writeChain;
  }
}

/** 加盐 scrypt 哈希：数据库仅保存 salt 与哈希值，校验使用恒定时间比较。 */
export class NodePasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<{ salt: string; hash: string }> {
    const salt = randomBytes(16).toString('hex');
    const derived = (await scrypt(password, salt, SCRYPT_KEY_LENGTH)) as Buffer;
    return { salt, hash: derived.toString('hex') };
  }

  async verify(password: string, salt: string, hash: string): Promise<boolean> {
    try {
      const derived = (await scrypt(password, salt, SCRYPT_KEY_LENGTH)) as Buffer;
      const expected = Buffer.from(hash, 'hex');
      if (expected.length !== derived.length) return false;
      return timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }
}

/** 会话 token：返回给客户端的是随机明文，落盘仅保存 SHA-256 摘要。 */
export class NodeTokenFactory implements TokenFactory {
  createToken(): string {
    return randomBytes(32).toString('hex');
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
