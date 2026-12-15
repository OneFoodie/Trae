/// <reference types="vite/client" />

// 浏览器访问（Vite 代理或桥接服务静态托管）使用同源相对路径；Tauri 打包态访问本地桥接服务。
export const isTauri =
  window.location.protocol.startsWith('tauri') || window.location.hostname === 'tauri.localhost';
export const API_BASE = import.meta.env.VITE_API_BASE ?? (isTauri ? 'http://127.0.0.1:8787' : '');

export const api = (path: string): string => `${API_BASE}${path}`;
