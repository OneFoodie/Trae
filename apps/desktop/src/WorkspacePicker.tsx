import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from './api';
import { DirectoryPicker } from './DirectoryPicker';
import { Icon } from './icons';
import { OnboardingFrame } from './OnboardingFrame';

export interface RecentWorkspaceItem {
  path: string;
  name: string;
  exists: boolean;
  lastUsedAt: number;
}

interface WorkspacePickerProps {
  username: string;
  onSelectWorkspace: (target: string) => Promise<void>;
  onLogout: () => void | Promise<void>;
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

/** 每次启动的工程目录选择页：最近目录、浏览目录、手动输入路径；选择后进入开发工作区。 */
export function WorkspacePicker({ username, onSelectWorkspace, onLogout }: WorkspacePickerProps) {
  const [recent, setRecent] = useState<RecentWorkspaceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const loadRecent = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(api('/api/workspace/recent'));
      const data = (await res.json().catch(() => ({}))) as {
        items?: RecentWorkspaceItem[];
        error?: string;
      };
      if (!res.ok) {
        setLoadError(data.error ?? '读取最近工程目录失败');
        return;
      }
      setRecent(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecent();
  }, [loadRecent]);

  const openPath = async (raw: string): Promise<void> => {
    const target = raw.trim();
    if (target.length === 0) {
      setError('请输入工程目录路径');
      return;
    }
    if (opening) return;
    setOpening(target);
    setError(null);
    try {
      await onSelectWorkspace(target);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(null);
    }
  };

  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    void openPath(manualPath);
  };

  const right = (
    <div className="onboarding-user">
      <span className="onboarding-user-name" title={username}>
        <Icon name="user" size={12} />
        {username}
      </span>
      <button type="button" className="ghost-sm" onClick={() => void onLogout()}>
        退出登录
      </button>
    </div>
  );

  return (
    <OnboardingFrame badge="选择工程目录" right={right}>
      <div className="workspace-picker">
        <div className="workspace-picker-card">
          <div className="workspace-picker-head">
            <span className="workspace-picker-icon">
              <Icon name="folderOpen" size={20} />
            </span>
            <div>
              <h1>选择工程目录</h1>
              <p>后续的文件浏览、检索、终端与 Agent 对话都在所选工程目录下进行。</p>
            </div>
          </div>

          <form className="workspace-manual" onSubmit={submitManual}>
            <div className="workspace-manual-label">输入目录路径</div>
            <div className="workspace-manual-row">
              <input
                type="text"
                value={manualPath}
                spellCheck={false}
                placeholder="例如 D:\\Projects\\my-app"
                onChange={(event) => {
                  setManualPath(event.target.value);
                  if (error) setError(null);
                }}
              />
              <button type="button" className="ghost-sm" onClick={() => setPickerOpen(true)}>
                <Icon name="folderOpen" size={12} />
                浏览目录…
              </button>
              <button type="submit" className="btn-primary sm" disabled={manualPath.trim().length === 0 || opening !== null}>
                {opening === manualPath.trim() && opening !== null ? '打开中…' : '打开目录'}
              </button>
            </div>
          </form>

          {error && (
            <div className="auth-banner error" role="alert">
              <Icon name="alert" size={13} />
              <span>{error}</span>
            </div>
          )}

          <div className="workspace-recent-head">
            <span>最近使用的工程目录</span>
            <button type="button" className="icon-btn tiny" title="刷新最近目录" onClick={() => void loadRecent()}>
              <Icon name="refresh" size={12} />
            </button>
          </div>

          <div className="workspace-recent-list">
            {loading ? (
              <div className="empty-hint">正在读取最近目录…</div>
            ) : loadError ? (
              <div className="dir-picker-error">{loadError}</div>
            ) : recent.length === 0 ? (
              <div className="empty-hint">暂无最近工程目录，请浏览或输入路径选择本地工程。</div>
            ) : (
              recent.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  className={`workspace-recent-item ${opening === item.path ? 'opening' : ''}`}
                  disabled={!item.exists || opening !== null}
                  title={item.exists ? item.path : `${item.path}（目录不存在）`}
                  onClick={() => void openPath(item.path)}
                >
                  <span className="workspace-recent-glyph">
                    <Icon name={item.exists ? 'folder' : 'alert'} size={15} />
                  </span>
                  <span className="workspace-recent-text">
                    <span className="workspace-recent-name">
                      {item.name}
                      {!item.exists && <span className="workspace-missing">目录不存在</span>}
                    </span>
                    <span className="workspace-recent-path">{item.path}</span>
                  </span>
                  <span className="workspace-recent-meta">
                    {opening === item.path ? (
                      <span className="spinner tiny" />
                    ) : (
                      <>
                        {formatTime(item.lastUsedAt)}
                        <Icon name="chevronRight" size={12} />
                      </>
                    )}
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="workspace-picker-foot">
            <Icon name="info" size={11} />
            每次启动都会先选择工程目录，不会默认打开示例项目
          </div>
        </div>

        <DirectoryPicker
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={async (path) => {
            await openPath(path);
          }}
        />
      </div>
    </OnboardingFrame>
  );
}
