import { isTauri } from './api.ts';

/** 窗口控制封装：Tauri 桌面环境调用原生窗口 API，浏览器环境做安全降级。 */

type AppWindow = {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  close: () => Promise<void>;
};

async function currentWindow(): Promise<AppWindow | null> {
  if (!isTauri) return null;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return getCurrentWindow() as unknown as AppWindow;
  } catch {
    return null;
  }
}

export async function minimizeAppWindow(): Promise<void> {
  const win = await currentWindow();
  if (win) {
    await win.minimize();
    return;
  }
  // 浏览器无法最小化窗口，静默忽略。
}

export async function toggleMaximizeAppWindow(): Promise<boolean | null> {
  const win = await currentWindow();
  if (!win) return null;
  await win.toggleMaximize();
  return win.isMaximized();
}

export async function isAppWindowMaximized(): Promise<boolean> {
  const win = await currentWindow();
  if (!win) return false;
  try {
    return await win.isMaximized();
  } catch {
    return false;
  }
}

export async function closeAppWindow(): Promise<void> {
  const win = await currentWindow();
  if (win) {
    await win.close();
    return;
  }
  window.close();
}
