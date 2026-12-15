import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';

export type ContextMenuItem =
  | { sep: true; id?: string }
  | {
      id: string;
      label: string;
      icon?: IconName;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      children?: ContextMenuItem[];
      onSelect?: () => void;
    };

export interface ContextMenuRequest {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

interface ContextMenuProps {
  menu: ContextMenuRequest | null;
  onClose: () => void;
}

function isActionItem(item: ContextMenuItem): item is Extract<ContextMenuItem, { id: string; label: string }> {
  return !('sep' in item && item.sep === true);
}

/** WPF 风格右键菜单：分组分隔线、图标、快捷键、禁用态、危险项与子菜单，并支持键盘操作。 */
export function ContextMenu({ menu, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const subRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const [activeIndex, setActiveIndex] = useState(-1);
  const [submenu, setSubmenu] = useState<{ index: number; left: number; top: number } | null>(null);
  const [subActiveIndex, setSubActiveIndex] = useState(-1);

  const items = menu?.items ?? [];
  const actionIndices = useMemo(
    () =>
      items
        .map((item, index) => ({ item, index }))
        .filter((entry) => isActionItem(entry.item))
        .map((entry) => entry.index),
    [items],
  );
  const enabledIndices = useMemo(
    () =>
      actionIndices.filter((index) => {
        const item = items[index];
        return item !== undefined && isActionItem(item) && item.disabled !== true;
      }),
    [actionIndices, items],
  );

  useEffect(() => {
    setActiveIndex(-1);
    setSubmenu(null);
    setSubActiveIndex(-1);
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 200;
    const height = el?.offsetHeight ?? 200;
    const margin = 8;
    const left = Math.min(menu.x, Math.max(margin, window.innerWidth - width - margin));
    const top = Math.min(menu.y, Math.max(margin, window.innerHeight - height - margin));
    setPos({ left: Math.max(margin, left), top: Math.max(margin, top) });
  }, [menu, items.length]);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || subRef.current?.contains(target)) return;
      onClose();
    };
    const onWindowBlur = (): void => onClose();
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', onClose);
    };
  }, [menu, onClose]);

  const runItem = useCallback(
    (item: ContextMenuItem) => {
      if (!isActionItem(item) || item.disabled === true) return;
      onClose();
      item.onSelect?.();
    },
    [onClose],
  );

  const openSubmenuFor = useCallback(
    (index: number, anchor: HTMLElement | null) => {
      const item = items[index];
      if (!item || !isActionItem(item) || !item.children || item.children.length === 0 || !anchor) {
        setSubmenu(null);
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const subWidth = 190;
      const left = rect.right + subWidth > window.innerWidth ? Math.max(8, rect.left - subWidth) : rect.right + 2;
      setSubmenu({ index, left, top: rect.top });
      setSubActiveIndex(-1);
    },
    [items],
  );

  useEffect(() => {
    if (!menu) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (submenu) {
          setSubmenu(null);
          setSubActiveIndex(-1);
        } else {
          onClose();
        }
        return;
      }
      if (submenu) {
        const subItem = items[submenu.index];
        const subChildren =
          subItem && isActionItem(subItem) && subItem.children
            ? subItem.children.filter((child) => isActionItem(child) && child.disabled !== true)
            : [];
        if (event.key === 'ArrowDown' && subChildren.length > 0) {
          event.preventDefault();
          setSubActiveIndex((index) => (index + 1) % subChildren.length);
          return;
        }
        if (event.key === 'ArrowUp' && subChildren.length > 0) {
          event.preventDefault();
          setSubActiveIndex((index) => (index - 1 + subChildren.length) % subChildren.length);
          return;
        }
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          setSubmenu(null);
          return;
        }
        if (event.key === 'Enter' && subChildren.length > 0) {
          event.preventDefault();
          const child = subChildren[subActiveIndex] ?? subChildren[0];
          if (child) runItem(child);
          return;
        }
      }
      if (enabledIndices.length === 0) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const currentPos = enabledIndices.indexOf(activeIndex);
        const nextPos =
          event.key === 'ArrowDown'
            ? (currentPos + 1) % enabledIndices.length
            : (currentPos - 1 + enabledIndices.length) % enabledIndices.length;
        const nextIndex = enabledIndices[currentPos === -1 ? 0 : nextPos] ?? enabledIndices[0]!;
        setActiveIndex(nextIndex);
        const item = items[nextIndex];
        if (item && isActionItem(item) && item.children && item.children.length > 0) {
          const el = menuRef.current?.querySelector<HTMLElement>(`[data-menu-index="${nextIndex}"]`) ?? null;
          openSubmenuFor(nextIndex, el);
        } else {
          setSubmenu(null);
        }
        return;
      }
      if (event.key === 'ArrowRight' && activeIndex >= 0) {
        const item = items[activeIndex];
        if (item && isActionItem(item) && item.children && item.children.length > 0) {
          event.preventDefault();
          const el = menuRef.current?.querySelector<HTMLElement>(`[data-menu-index="${activeIndex}"]`) ?? null;
          openSubmenuFor(activeIndex, el);
        }
        return;
      }
      if (event.key === 'Enter' && activeIndex >= 0) {
        event.preventDefault();
        const item = items[activeIndex];
        if (item && isActionItem(item)) runItem(item);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menu, items, submenu, subActiveIndex, activeIndex, enabledIndices, onClose, openSubmenuFor, runItem]);

  if (!menu) return null;

  const renderItems = (list: ContextMenuItem[], level: 'root' | 'sub'): ReactNode =>
    list.map((item, index) => {
      if (!isActionItem(item)) {
        return <div key={item.id ?? `sep-${index}`} className="ctx-sep" role="separator" />;
      }
      const action = item;
      const active = level === 'root' ? activeIndex === index : subActiveIndex === index;
      return (
        <button
          key={action.id}
          type="button"
          role="menuitem"
          data-menu-index={level === 'root' ? index : undefined}
          className={`ctx-item ${active ? 'active' : ''} ${action.danger ? 'danger' : ''} ${
            action.disabled ? 'disabled' : ''
          }`}
          disabled={action.disabled === true}
          onMouseEnter={(event) => {
            if (level === 'root') {
              setActiveIndex(index);
              if (action.children && action.children.length > 0) openSubmenuFor(index, event.currentTarget);
              else setSubmenu(null);
            } else {
              setSubActiveIndex(index);
            }
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (action.children && action.children.length > 0) {
              openSubmenuFor(level === 'root' ? index : (submenu?.index ?? index), event.currentTarget);
              return;
            }
            runItem(action);
          }}
        >
          <span className="ctx-icon">{action.icon ? <Icon name={action.icon} size={12} /> : null}</span>
          <span className="ctx-label">{action.label}</span>
          {action.shortcut && <span className="ctx-shortcut">{action.shortcut}</span>}
          {action.children && action.children.length > 0 && (
            <span className="ctx-arrow">
              <Icon name="chevronRight" size={11} />
            </span>
          )}
        </button>
      );
    });

  const subItem = submenu ? items[submenu.index] : undefined;
  const subChildren = subItem && isActionItem(subItem) ? (subItem.children ?? []) : [];

  return (
    <div className="ctx-layer" data-ctx-root>
      <div
        ref={menuRef}
        className="ctx-menu"
        role="menu"
        style={{ left: pos.left, top: pos.top }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {renderItems(items, 'root')}
      </div>
      {submenu && subChildren.length > 0 && (
        <div
          ref={subRef}
          className="ctx-menu ctx-submenu"
          role="menu"
          style={{ left: submenu.left, top: Math.min(submenu.top, window.innerHeight - 40 - subChildren.length * 28) }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {renderItems(subChildren, 'sub')}
        </div>
      )}
    </div>
  );
}
