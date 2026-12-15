import { useCallback, useEffect, useState } from 'react';
import { isTauri } from './api';
import { Icon } from './icons';

interface UpdaterStatus {
  enabled: boolean;
  reason: string | null;
  currentVersion: string;
  endpoint: string | null;
}

interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  version: string | null;
  notes: string | null;
  date: string | null;
}

async function invokeTauri<T>(command: string): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command);
}

function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 应用更新区：仅在桌面安装版且配置了签名公钥与更新源时启用；未签名构建明确禁用并说明。 */
export function UpdateSection() {
  const [status, setStatus] = useState<UpdaterStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!isTauri) {
      setStatus({
        enabled: false,
        reason: '浏览器模式不支持桌面自动更新，请在桌面安装版中使用。',
        currentVersion: '-',
        endpoint: null,
      });
      return;
    }
    try {
      const result = await invokeTauri<UpdaterStatus>('updater_status');
      setStatus(result);
    } catch (err) {
      setStatusError(errorText(err) || '读取更新状态失败');
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const check = useCallback(async () => {
    if (!isTauri || checking || installing) return;
    setChecking(true);
    setError(null);
    try {
      const info = await invokeTauri<UpdateInfo>('check_for_update');
      setUpdateInfo(info);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setChecking(false);
    }
  }, [checking, installing]);

  const install = useCallback(async () => {
    if (!isTauri || installing) return;
    setInstalling(true);
    setError(null);
    try {
      await invokeTauri<void>('install_update');
    } catch (err) {
      setError(errorText(err));
      setInstalling(false);
    }
  }, [installing]);

  return (
    <section className="settings-section update-section">
      <div className="settings-section-title">应用更新</div>
      {statusError ? (
        <div className="settings-banner error">{statusError}</div>
      ) : !status ? (
        <div className="settings-note">正在读取更新状态…</div>
      ) : (
        <>
          <div className="update-row">
            <span className="update-version">当前版本 v{status.currentVersion}</span>
            <span className={`settings-key-status ${status.enabled ? 'configured' : ''}`}>
              {status.enabled ? '自动更新已启用' : '自动更新已禁用'}
            </span>
          </div>
          {!status.enabled && (
            <div className="settings-note">{status.reason ?? '当前构建未启用自动更新。'}</div>
          )}
          {status.enabled && status.endpoint && (
            <div className="settings-note update-endpoint" title={status.endpoint}>
              更新源：{status.endpoint}
            </div>
          )}
          {error && <div className="settings-banner error">{error}</div>}
          {updateInfo &&
            (updateInfo.available ? (
              <div className="update-available">
                <div className="update-title">发现新版本 v{updateInfo.version}</div>
                {updateInfo.date && <div className="settings-note">发布时间：{updateInfo.date}</div>}
                {updateInfo.notes && <pre className="update-notes">{updateInfo.notes}</pre>}
              </div>
            ) : (
              <div className="settings-note">当前已是最新版本（v{updateInfo.currentVersion}）。</div>
            ))}
          {installing && (
            <div className="settings-note">正在下载并安装更新，应用可能会自动重启…</div>
          )}
          {status.enabled && (
            <div className="update-actions">
              <button
                type="button"
                className="ghost-sm"
                onClick={() => void check()}
                disabled={checking || installing}
              >
                <Icon name="refresh" size={11} />
                {checking ? '检查中…' : '检查更新'}
              </button>
              {updateInfo?.available && (
                <button
                  type="button"
                  className="btn-primary sm"
                  onClick={() => void install()}
                  disabled={installing || checking}
                >
                  <Icon name="arrowUp" size={11} />
                  {installing ? '正在安装…' : `安装 v${updateInfo.version}`}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
