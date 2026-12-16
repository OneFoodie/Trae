import { normalizeLocale, type Locale } from './i18n.ts';
import {
  DEFAULT_THEME_ID,
  isThemeId,
  normalizeAccentColor,
  type ThemeId,
} from './themes.ts';

export interface UiPrefs {
  terminalFontSize: number;
  locale: Locale;
  theme: ThemeId;
  /** 自定义强调色（#rrggbb），null 表示跟随主题。 */
  accentColor: string | null;
}

export const UI_PREFS_STORAGE_KEY = 'loom.ui.prefs.v1';
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const DEFAULT_UI_PREFS: UiPrefs = {
  terminalFontSize: 12,
  locale: 'zh-CN',
  theme: DEFAULT_THEME_ID,
  accentColor: null,
};

export function clampTerminalFontSize(value: unknown): number {
  const num =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.round(value)
      : DEFAULT_UI_PREFS.terminalFontSize;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, num));
}

export function loadUiPrefs(): UiPrefs {
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    const parsed = JSON.parse(raw) as {
      terminalFontSize?: unknown;
      locale?: unknown;
      theme?: unknown;
      accentColor?: unknown;
    };
    return {
      terminalFontSize: clampTerminalFontSize(parsed.terminalFontSize),
      locale: normalizeLocale(parsed.locale),
      theme: isThemeId(parsed.theme) ? parsed.theme : DEFAULT_UI_PREFS.theme,
      accentColor: normalizeAccentColor(parsed.accentColor),
    };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function saveUiPrefs(prefs: UiPrefs): void {
  try {
    window.localStorage.setItem(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        terminalFontSize: clampTerminalFontSize(prefs.terminalFontSize),
        locale: normalizeLocale(prefs.locale),
        theme: isThemeId(prefs.theme) ? prefs.theme : DEFAULT_UI_PREFS.theme,
        accentColor: normalizeAccentColor(prefs.accentColor),
      }),
    );
  } catch {
    // localStorage 不可用时忽略，仅本次会话生效。
  }
}
