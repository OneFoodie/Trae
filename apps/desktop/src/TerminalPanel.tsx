import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { api, apiFetch, notifyUnauthorized } from './api';
import { Icon } from './icons';

interface TerminalInfo {
  sessionId: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
}

type TermStatus = 'connecting' | 'running' | 'exited' | 'error';

type StreamPayload =
  | { type: 'snapshot'; data: string; running: boolean; exitCode: number | null }
  | { type: 'data'; data: string }
  | { type: 'exit'; exitCode: number }
  | { type: 'error'; message: string };

function cssVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}

/** 根据当前界面主题生成 xterm 配色，使底部终端与整体风格保持一致。 */
function buildTerminalTheme(): Record<string, string> {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const light = root.dataset.themeMode === 'light';
  const background = cssVar(style, '--surface-bottom', '#0b0e14');
  const foreground = cssVar(style, '--text', '#c9d3e6');
  const accent = cssVar(style, '--accent', '#5d7cff');
  const accent2 = cssVar(style, '--accent-2', '#8aa2ff');
  const red = cssVar(style, '--red', '#f06a6a');
  const green = cssVar(style, '--green', '#3ecf8e');
  const yellow = cssVar(style, '--yellow', '#e6b450');
  const magenta = cssVar(style, '--purple', '#b58cff');
  const text2 = cssVar(style, '--text-2', '#9ba6ba');
  const text3 = cssVar(style, '--text-3', '#647087');
  const selection = `color-mix(in srgb, ${accent} ${light ? '24%' : '35%'}, transparent)`;
  if (light) {
    return {
      background,
      foreground,
      cursor: accent,
      selectionBackground: selection,
      black: '#2d2a24',
      red,
      green,
      yellow,
      blue: accent,
      magenta,
      cyan: '#2b8a9a',
      white: '#e6e1d7',
      brightBlack: text3,
      brightRed: red,
      brightGreen: green,
      brightYellow: yellow,
      brightBlue: accent2,
      brightMagenta: magenta,
      brightCyan: '#3aa1b3',
      brightWhite: text2,
    };
  }
  return {
    background,
    foreground,
    cursor: accent2,
    selectionBackground: selection,
    black: background,
    red,
    green,
    yellow,
    blue: accent,
    magenta,
    cyan: '#56b6c2',
    white: foreground,
    brightBlack: text3,
    brightRed: red,
    brightGreen: green,
    brightYellow: yellow,
    brightBlue: accent2,
    brightMagenta: '#c9a8ff',
    brightCyan: '#7dd3de',
    brightWhite: '#eef2fa',
  };
}

/** 底部面板的真实交互终端：连接桥接服务的持久 PTY 会话，支持输入、粘贴、缩放与重启。 */
export function TerminalPanel({
  fontSize = 12,
  themeKey = 'midnight',
  accentColor = null,
}: {
  fontSize?: number;
  themeKey?: string;
  accentColor?: string | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const inputChainRef = useRef<Promise<void>>(Promise.resolve());
  const sessionReqRef = useRef(0);
  const startedRef = useRef(false);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<TermStatus>('connecting');
  const [shellLabel, setShellLabel] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  const sendResize = useCallback(() => {
    const term = termRef.current;
    if (!term || !startedRef.current) return;
    void apiFetch('/api/terminal/resize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cols: term.cols, rows: term.rows }),
    }).catch(() => undefined);
  }, []);

  const startSession = useCallback(
    async (restart: boolean): Promise<void> => {
      const term = termRef.current;
      if (!term) return;
      try {
        fitRef.current?.fit();
      } catch {
        // 容器尺寸尚未稳定时沿用当前行列数。
      }
      const token = ++sessionReqRef.current;
      startedRef.current = false;
      setStatus('connecting');
      setMessage(null);
      try {
        const res = await apiFetch(restart ? '/api/terminal/restart' : '/api/terminal/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cols: term.cols, rows: term.rows }),
        });
        const data = (await res.json().catch(() => ({}))) as Partial<TerminalInfo> & { error?: string };
        if (token !== sessionReqRef.current) return;
        if (!res.ok || typeof data.sessionId !== 'string') {
          const errMsg = data.error ?? '终端启动失败';
          setStatus('error');
          setMessage(errMsg);
          term.write(`\r\n\x1b[31m${errMsg}\x1b[0m\r\n`);
          return;
        }
        startedRef.current = true;
        setShellLabel(data.shell ?? '');
        setSessionId(data.sessionId);
        setStatus('running');
        sendResize();
      } catch (err) {
        if (token !== sessionReqRef.current) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        setStatus('error');
        setMessage(errMsg);
        term.write(`\r\n\x1b[31m终端连接失败: ${errMsg}\x1b[0m\r\n`);
      }
    },
    [sendResize],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', 'Fira Code', Consolas, monospace",
      fontSize: fontSizeRef.current,
      lineHeight: 1.25,
      scrollback: 3000,
      theme: buildTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    const fitSafe = (): void => {
      if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
      try {
        fit.fit();
      } catch {
        // 容器尺寸异常时忽略，后续 ResizeObserver 会重试。
      }
    };
    fitSafe();
    const dataSub = term.onData((data) => {
      inputChainRef.current = inputChainRef.current
        .then(async () => {
          try {
            const res = await apiFetch('/api/terminal/input', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data }),
            });
            if (res.status === 401) notifyUnauthorized();
            if (res.status === 409) setStatus('exited');
          } catch {
            // 桥接服务暂不可达时忽略，SSE 重连后继续。
          }
        })
        .catch(() => undefined);
    });
    const resizeSub = term.onResize(() => {
      sendResize();
    });
    const observer = new ResizeObserver(() => {
      fitSafe();
    });
    observer.observe(host);
    const focusTimer = window.setTimeout(() => {
      fitSafe();
      term.focus();
      sendResize();
    }, 0);
    void startSession(false);
    return () => {
      window.clearTimeout(focusTimer);
      sessionReqRef.current += 1;
      startedRef.current = false;
      observer.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      inputChainRef.current = Promise.resolve();
    };
  }, [sendResize, startSession]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildTerminalTheme();
  }, [themeKey, accentColor]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    const host = hostRef.current;
    if (host && host.clientWidth > 0 && host.clientHeight > 0) {
      try {
        fitRef.current?.fit();
      } catch {
        // 忽略尺寸暂不可用时的重排失败。
      }
    }
    sendResize();
  }, [fontSize, sendResize]);

  useEffect(() => {
    if (!sessionId) return;
    let closed = false;
    const source = new EventSource(api(`/api/terminal/stream?sessionId=${encodeURIComponent(sessionId)}`));
    source.onmessage = (event) => {
      if (closed || !termRef.current) return;
      let payload: StreamPayload;
      try {
        payload = JSON.parse(event.data) as StreamPayload;
      } catch {
        return;
      }
      const term = termRef.current;
      if (payload.type === 'snapshot') {
        term.reset();
        if (payload.data) term.write(payload.data);
        if (payload.running) {
          setStatus('running');
        } else {
          setStatus('exited');
          if (payload.exitCode !== null) {
            term.write(`\r\n\x1b[90m[进程已退出，退出码 ${payload.exitCode}]\x1b[0m\r\n`);
          }
          source.close();
        }
      } else if (payload.type === 'data') {
        term.write(payload.data);
      } else if (payload.type === 'exit') {
        setStatus('exited');
        term.write(`\r\n\x1b[90m[进程已退出，退出码 ${payload.exitCode}]\x1b[0m\r\n`);
        source.close();
      } else if (payload.type === 'error') {
        // 会话失效等错误帧：关闭连接避免 EventSource 自动重连形成循环，提示用户手动重启。
        closed = true;
        setStatus('error');
        setMessage(payload.message);
        source.close();
      }
    };
    return () => {
      closed = true;
      source.close();
    };
  }, [sessionId]);

  return (
    <div className="term-panel">
      <div className="term-toolbar">
        <span className={`term-dot ${status}`} />
        <span className="term-label">
          {status === 'running'
            ? shellLabel || '终端运行中'
            : status === 'connecting'
              ? '正在启动终端…'
              : status === 'exited'
                ? '进程已退出'
                : '终端不可用'}
        </span>
        {message && (
          <span className="term-message" title={message}>
            {message}
          </span>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="ghost-sm"
          onClick={() => {
            termRef.current?.clear();
            termRef.current?.focus();
          }}
        >
          <Icon name="list" size={11} />
          清空
        </button>
        <button
          type="button"
          className="ghost-sm"
          onClick={() => void startSession(true)}
          disabled={status === 'connecting'}
        >
          <Icon name="refresh" size={11} />
          重启
        </button>
      </div>
      <div className="term-host" ref={hostRef} onClick={() => termRef.current?.focus()} />
    </div>
  );
}
