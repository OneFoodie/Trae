/// <reference types="vite/client" />

// 浏览器访问（Vite 代理或桥接服务静态托管）使用同源相对路径；Tauri 打包态访问本地桥接服务。
export const isTauri =
  window.location.protocol.startsWith('tauri') || window.location.hostname === 'tauri.localhost';
export const API_BASE = import.meta.env.VITE_API_BASE ?? (isTauri ? 'http://127.0.0.1:8787' : '');

const TOKEN_STORAGE_KEY = 'loom.auth.token';
const USERNAME_STORAGE_KEY = 'loom.auth.username';

export function getAuthToken(): string {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setAuthToken(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // localStorage 不可用时保持内存态（刷新后需重新登录）
  }
}

export function getSavedUsername(): string {
  try {
    return window.localStorage.getItem(USERNAME_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setSavedUsername(username: string | null): void {
  try {
    if (username) window.localStorage.setItem(USERNAME_STORAGE_KEY, username);
    else window.localStorage.removeItem(USERNAME_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function notifyUnauthorized(): void {
  window.dispatchEvent(new CustomEvent('loom:unauthorized'));
}

/**
 * 生成 API 地址并附带登录 token。
 * 服务端同时支持 Authorization 头与 ?token=，这里统一用查询参数，
 * 从而让 EventSource 与已有的 fetch(api(...)) 调用自动带上凭据。
 */
export function api(path: string): string {
  const base = `${API_BASE}${path}`;
  if (path.startsWith('/api/auth/login') || path.startsWith('/api/auth/register')) return base;
  const token = getAuthToken();
  if (!token) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(token)}`;
}

/** 带 401 处理的请求封装（新代码优先使用；旧的 fetch(api(...)) 仍会带 token）。 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(api(path), init);
  if (res.status === 401 && !path.startsWith('/api/auth/')) notifyUnauthorized();
  return res;
}
