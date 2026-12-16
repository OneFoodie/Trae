/** 上下文装配可见性提示：截断与缺失引用需要在界面明确展示，避免静默丢弃。 */
export interface ContextNotice {
  kind: 'truncated' | 'missing';
  label: string;
  detail: string;
}
