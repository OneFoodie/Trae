import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Icon } from './icons';

interface FsEntry {
  name: string;
  path: string;
}

interface FsListing {
  roots: string[];
  path: string | null;
  parent: string | null;
  entries: FsEntry[];
}

interface DirectoryPickerProps {
  open: boolean;
  current?: string;
  onClose: () => void;
  onSelect: (path: string) => Promise<void>;
}

function baseName(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 目录选择弹窗：通过 /api/fs/list 浏览允许根目录内的文件夹并切换工作区。 */
export function DirectoryPicker({ open, current, onClose, onSelect }: DirectoryPickerProps) {
  const [listing, setListing] = useState<FsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [pathInput, setPathInput] = useState('');

  const load = useCallback(async (target?: string) => {
    setLoading(true);
    setError(null);
    try {
      const query = target ? `?path=${encodeURIComponent(target)}` : '';
      const res = await fetch(api(`/api/fs/list${query}`));
      const data = (await res.json().catch(() => ({}))) as Partial<FsListing> & { error?: string };
      if (!res.ok) {
        setError(data.error ?? '读取目录失败');
        return;
      }
      setListing({
        roots: Array.isArray(data.roots) ? data.roots : [],
        path: typeof data.path === 'string' ? data.path : null,
        parent: typeof data.parent === 'string' ? data.parent : null,
        entries: Array.isArray(data.entries) ? data.entries : [],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setListing(null);
    setError(null);
    setSwitching(false);
    setPathInput('');
    void load();
  }, [open, load]);

  useEffect(() => {
    if (listing?.path) setPathInput(listing.path);
  }, [listing?.path]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const confirm = async () => {
    const target = listing?.path;
    if (!target || switching) return;
    setSwitching(true);
    setError(null);
    try {
      await onSelect(target);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dir-picker" role="dialog" aria-modal="true" aria-label="选择工作区目录">
        <div className="dir-picker-head">
          <span className="dir-picker-title">
            <Icon name="folderOpen" size={14} />
            选择工作区目录
          </span>
          <button type="button" className="icon-btn tiny" onClick={onClose} title="关闭">
            <Icon name="close" size={12} />
          </button>
        </div>
        <div className="dir-picker-path">
          <button
            type="button"
            className="ghost-sm"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && void load(listing.parent)}
            title="上一级"
          >
            <Icon name="arrowUp" size={11} />
            上一级
          </button>
          <form
            className="dir-picker-goto"
            onSubmit={(event) => {
              event.preventDefault();
              const target = pathInput.trim();
              if (target.length > 0) void load(target);
              else void load();
            }}
          >
            <input
              type="text"
              value={pathInput}
              spellCheck={false}
              placeholder="输入目录路径后按 Enter 跳转（留空回到根目录）"
              onChange={(event) => setPathInput(event.target.value)}
            />
            <button
              type="submit"
              className="ghost-sm"
              disabled={loading}
              title={pathInput.trim().length > 0 ? '跳转到该路径' : '回到根目录列表'}
            >
              {pathInput.trim().length > 0 ? '前往' : '根目录'}
            </button>
          </form>
        </div>
        <div className="dir-picker-list" role="listbox" aria-label="目录列表">
          {loading ? (
            <div className="empty-hint">正在读取目录…</div>
          ) : error ? (
            <div className="dir-picker-error">{error}</div>
          ) : listing && listing.entries.length === 0 ? (
            <div className="empty-hint">该目录下没有子目录</div>
          ) : (
            listing?.entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={`dir-picker-item ${entry.path === current ? 'current' : ''}`}
                onClick={() => void load(entry.path)}
                title={entry.path}
              >
                <Icon name="folder" size={13} />
                <span>{listing.path === null ? baseName(entry.path) : entry.name}</span>
                <Icon name="chevronRight" size={12} />
              </button>
            ))
          )}
        </div>
        <div className="dir-picker-foot">
          <span className="dir-picker-hint" title={listing?.path ?? ''}>
            {listing?.path ? baseName(listing.path) : '请先进入一个目录'}
          </span>
          <span className="spacer" />
          <button type="button" className="ghost-sm" onClick={onClose} disabled={switching}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary sm"
            onClick={() => void confirm()}
            disabled={!listing?.path || loading || switching}
          >
            {switching ? '切换中…' : '选择此目录'}
          </button>
        </div>
      </div>
    </div>
  );
}
