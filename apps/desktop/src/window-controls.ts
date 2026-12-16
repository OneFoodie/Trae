import { isTauri } from './api.ts';

/** 窗口控制封装：Tauri 桌面环境调用原生窗口 API，浏览器环境做安全降级。 */

type AppWindow = {
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  unmaximize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  close: () => Promise<void>;
  startDragging: () => Promise<void>;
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

function nudgeWebviewRepaint(): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  window.dispatchEvent(new Event('resize'));
  root.classList.add('window-repaint');
  void root.offsetHeight;
  window.requestAnimationFrame(() => {
    root.classList.remove('window-repaint');
    window.dispatchEvent(new Event('resize'));
    void root.offsetHeight;
  });
}

/** 窗口最大化/还原后强制触发 WebView 布局重算与重绘，避免界面停留在旧尺寸。 */
export function refreshWebviewSurface(): void {
  nudgeWebviewRepaint();
  window.setTimeout(nudgeWebviewRepaint, 80);
  window.setTimeout(nudgeWebviewRepaint, 240);
  window.setTimeout(nudgeWebviewRepaint, 500);
}

export async function minimizeAppWindow(): Promise<void> {
  const win = await currentWindow();
  if (win) {
    await win.minimize();
    refreshWebviewSurface();
    return;
  }
  // 浏览器无法最小化窗口，静默忽略。
}

export async function toggleMaximizeAppWindow(): Promise<boolean | null> {
  const win = await currentWindow();
  if (!win) return null;
  await win.toggleMaximize();
  refreshWebviewSurface();
  const state = await win.isMaximized();
  refreshWebviewSurface();
  return state;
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

/** 主动开始拖拽窗口：用于无边框标题栏任意空白区域（Tauri 原生拖拽区域对子元素不生效时兜底）。 */
export async function startAppWindowDrag(): Promise<void> {
  const win = await currentWindow();
  if (!win) return;
  try {
    await win.startDragging();
    refreshWebviewSurface();
  } catch {
    // 窗口不可拖拽（如最大化或浏览器环境）时忽略
  }
}

/**
 * 标题栏按下处理：左键按下立即进入系统拖拽；双击的第二次按下不再拖拽，交给双击处理器。
 */
export function beginAppWindowDragTracking(event: {
  button: number;
  clientX: number;
  clientY: number;
  detail?: number;
  target: EventTarget | null;
}): void {
  if (event.button !== 0) return;
  if ((event.detail ?? 1) > 1) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('button, input, textarea, select, a, [data-no-drag]')) return;
  void startAppWindowDrag();
}

/** 订阅系统窗口尺寸变化，同步最大化状态并在原生调整大小后刷新界面。 */
export async function subscribeWindowResize(
  onChange: (maximized: boolean) => void,
): Promise<() => void> {
  if (!isTauri) return () => undefined;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    const unlisten = await win.onResized(() => {
      refreshWebviewSurface();
      void win
        .isMaximized()
        .then(onChange)
        .catch(() => undefined);
    });
    return () => {
      try {
        unlisten();
      } catch {
        // 窗口已关闭时忽略
      }
    };
  } catch {
    return () => undefined;
  }
}

/**
 * 双击标题栏空白处：已最大化则还原，未最大化则最大化。
 * 返回操作结果，供界面同步窗口状态。
 */
export async function toggleTitlebarDoubleClickWindow(): Promise<'restored' | 'maximized' | 'none'> {
  const win = await currentWindow();
  if (!win) return 'none';
  try {
    if (await win.isMaximized()) {
      await win.unmaximize();
      refreshWebviewSurface();
      return 'restored';
    }
    await win.maximize();
    refreshWebviewSurface();
    return 'maximized';
  } catch {
    return 'none';
  }
}
