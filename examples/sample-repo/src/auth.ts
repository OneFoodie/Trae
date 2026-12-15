import { createHash, timingSafeEqual } from 'node:crypto';

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
}

/**
 * 校验用户输入的明文密码与存储的 SHA-256 哈希是否一致。
 * 使用固定时间比较，避免时序侧信道。
 */
export async function verifyPassword(input: string, storedHash: string): Promise<boolean> {
  if (input.length === 0 || storedHash.length === 0) return false;
  const digest = createHash('sha256').update(input).digest('hex');
  const left = Buffer.from(digest, 'utf8');
  const right = Buffer.from(storedHash, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function login(
  users: UserRecord[],
  email: string,
  password: string,
): Promise<UserRecord | null> {
  const user = users.find((item) => item.email === email);
  if (!user) return null;
  const ok = await verifyPassword(password, user.passwordHash);
  return ok ? user : null;
}
