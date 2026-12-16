import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import {
  beginAppWindowDragTracking,
  closeAppWindow,
  minimizeAppWindow,
  toggleMaximizeAppWindow,
  toggleTitlebarDoubleClickWindow,
} from './window-controls';
import { Icon } from './icons';

/** 登录页 / 工程目录选择页共用的无边框窗口外框：保留拖拽区域与窗口控制按钮。 */
export function OnboardingFrame({
  badge,
  right,
  children,
}: {
  badge?: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="onboarding">
      <header
        className="titlebar onboarding-titlebar"
        data-tauri-drag-region
        onMouseDown={(event: ReactMouseEvent) => {
          beginAppWindowDragTracking(event);
        }}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest('button, input, textarea, select, a, [data-no-drag]')) return;
          void toggleTitlebarDoubleClickWindow();
        }}
      >
        <div className="titlebar-left">
          <span className="brand-badge" data-tauri-drag-region>
            <Icon name="sparkle" size={12} />
          </span>
          <span className="brand-name" data-tauri-drag-region>
            Loom
          </span>
          {badge && (
            <>
              <span className="titlebar-sep" />
              <span className="onboarding-badge">{badge}</span>
            </>
          )}
        </div>
        <span data-tauri-drag-region />
        <div className="titlebar-right">
          {right}
          <div className="traffic">
            <button
              type="button"
              className="t-red"
              title="关闭窗口"
              aria-label="关闭窗口"
              onClick={() => void closeAppWindow()}
            />
            <button
              type="button"
              className="t-yellow"
              title="最小化"
              aria-label="最小化"
              onClick={() => void minimizeAppWindow()}
            />
            <button
              type="button"
              className="t-green"
              title="最大化 / 还原"
              aria-label="最大化 / 还原"
              onClick={() => void toggleMaximizeAppWindow()}
            />
          </div>
        </div>
      </header>
      <div className="onboarding-body">{children}</div>
    </div>
  );
}
