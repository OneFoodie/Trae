/** 整体界面风格预设与主题应用（纯前端 CSS 变量切换，支持自定义强调色）。 */

export type ThemeId = 'midnight' | 'aurora' | 'forest' | 'ember' | 'daylight' | 'paper';
export type ThemeMode = 'dark' | 'light';

export interface ThemePreset {
  id: ThemeId;
  name: string;
  description: string;
  mode: ThemeMode;
  /** 主题预览色板：背景、面板、强调色、文字。 */
  swatches: [string, string, string, string];
  /** 主题默认强调色（供自定义强调色回退显示）。 */
  accentHex: string;
}

export const DEFAULT_THEME_ID: ThemeId = 'midnight';

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'midnight',
    name: '深空夜',
    description: '默认深色风格，蓝调强调色',
    mode: 'dark',
    swatches: ['#0b0d12', '#131822', '#5d7cff', '#e9edf5'],
    accentHex: '#5d7cff',
  },
  {
    id: 'aurora',
    name: '极光紫',
    description: '深紫夜色风格，柔和紫色强调',
    mode: 'dark',
    swatches: ['#0d0b16', '#181426', '#8b6dff', '#ece8f8'],
    accentHex: '#8b6dff',
  },
  {
    id: 'forest',
    name: '森林绿',
    description: '沉静深绿风格，青绿强调色',
    mode: 'dark',
    swatches: ['#08110e', '#10201a', '#35c98b', '#e8f5ef'],
    accentHex: '#35c98b',
  },
  {
    id: 'ember',
    name: '暖阳棕',
    description: '深棕暖色风格，橙色强调色',
    mode: 'dark',
    swatches: ['#140f0b', '#221a14', '#e58a3c', '#f3ebe2'],
    accentHex: '#e58a3c',
  },
  {
    id: 'daylight',
    name: '日光浅色',
    description: '清爽浅色风格，蓝色强调色',
    mode: 'light',
    swatches: ['#f3f5f9', '#ffffff', '#3f63f0', '#1c2433'],
    accentHex: '#3f63f0',
  },
  {
    id: 'paper',
    name: '暖纸米白',
    description: '柔和暖色浅色风格，陶土橙强调',
    mode: 'light',
    swatches: ['#f4f1ea', '#fdfbf6', '#c05a2c', '#2d2a24'],
    accentHex: '#c05a2c',
  },
];

const THEME_IDS = new Set<string>(THEME_PRESETS.map((preset) => preset.id));

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_IDS.has(value);
}

export function normalizeAccentColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function themePresetOf(id: ThemeId): ThemePreset {
  return THEME_PRESETS.find((preset) => preset.id === id) ?? THEME_PRESETS[0]!;
}

/** 应用整体界面风格与可选的强调色覆盖（设置 documentElement 属性与内联变量）。 */
export function applyTheme(theme: ThemeId, accentColor?: string | null): void {
  const root = document.documentElement;
  const preset = themePresetOf(theme);
  root.dataset.theme = preset.id;
  root.dataset.themeMode = preset.mode;
  root.style.colorScheme = preset.mode;
  const accent = normalizeAccentColor(accentColor);
  if (accent) {
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-2', `color-mix(in srgb, ${accent} 72%, white)`);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${accent} 16%, transparent)`);
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-2');
    root.style.removeProperty('--accent-soft');
  }
}
