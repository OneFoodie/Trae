import { useState, type FormEvent } from 'react';
import { api, setAuthToken, setSavedUsername } from './api';
import { Icon } from './icons';
import { OnboardingFrame } from './OnboardingFrame';

export interface AuthSuccessPayload {
  username: string;
  token: string;
}

interface LoginScreenProps {
  hasAccount: boolean;
  defaultUsername?: string;
  connectionError?: string | null;
  onRetry?: () => void;
  onAuthenticated: (payload: AuthSuccessPayload) => void;
}

/** 初始登录/注册页：首次启动创建本地账号，之后输入用户名与密码登录（token 有效期 30 天）。 */
export function LoginScreen({
  hasAccount,
  defaultUsername = '',
  connectionError,
  onRetry,
  onAuthenticated,
}: LoginScreenProps) {
  const [username, setUsername] = useState(defaultUsername);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (submitting) return;
    const name = username.trim();
    if (name.length === 0) {
      setError('请输入用户名');
      return;
    }
    if (password.length === 0) {
      setError('请输入密码');
      return;
    }
    if (!hasAccount && password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(api(hasAccount ? '/api/auth/login' : '/api/auth/register'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: name, password }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        username?: string;
        error?: string;
      };
      if (!res.ok || typeof data.token !== 'string' || typeof data.username !== 'string') {
        setError(data.error ?? (hasAccount ? '登录失败' : '注册失败'));
        return;
      }
      setAuthToken(data.token);
      setSavedUsername(data.username);
      onAuthenticated({ username: data.username, token: data.token });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <OnboardingFrame badge={hasAccount ? '登录' : '初始化账号'}>
      <div className="auth-screen">
        <div className="auth-card">
          <div className="auth-brand">
            <span className="auth-logo">
              <Icon name="sparkle" size={22} />
            </span>
            <div>
              <h1>Loom</h1>
              <p>{hasAccount ? '登录本地账号以继续使用工作台' : '首次使用，请创建一个本地账号'}</p>
            </div>
          </div>

          {connectionError && (
            <div className="auth-banner error" role="alert">
              <Icon name="alert" size={13} />
              <span>{connectionError}</span>
              {onRetry && (
                <button type="button" className="ghost-sm" onClick={onRetry}>
                  重试
                </button>
              )}
            </div>
          )}

          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <label className="auth-field">
              <span>用户名</span>
              <input
                type="text"
                name="username"
                autoComplete="username"
                spellCheck={false}
                value={username}
                placeholder={hasAccount ? '输入用户名' : '2-32 个字符，支持中文/字母/数字'}
                onChange={(event) => {
                  setUsername(event.target.value);
                  if (error) setError(null);
                }}
              />
            </label>
            <label className="auth-field">
              <span>密码</span>
              <input
                type="password"
                name="password"
                autoComplete={hasAccount ? 'current-password' : 'new-password'}
                value={password}
                placeholder={hasAccount ? '输入密码' : '至少 6 个字符'}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (error) setError(null);
                }}
              />
            </label>
            {!hasAccount && (
              <label className="auth-field">
                <span>确认密码</span>
                <input
                  type="password"
                  name="confirmPassword"
                  autoComplete="new-password"
                  value={confirmPassword}
                  placeholder="再次输入密码"
                  onChange={(event) => {
                    setConfirmPassword(event.target.value);
                    if (error) setError(null);
                  }}
                />
              </label>
            )}
            {error && (
              <div className="auth-banner error" role="alert">
                <Icon name="alert" size={13} />
                <span>{error}</span>
              </div>
            )}
            <button type="submit" className="btn-primary auth-submit" disabled={submitting}>
              {submitting ? (hasAccount ? '登录中…' : '创建中…') : hasAccount ? '登录' : '创建并登录'}
            </button>
          </form>

          <div className="auth-foot">
            <Icon name="shield" size={11} />
            本地账号，密码以加盐哈希保存在本机 ~/.loom/auth.json；登录状态保留 30 天
          </div>
        </div>
      </div>
    </OnboardingFrame>
  );
}
