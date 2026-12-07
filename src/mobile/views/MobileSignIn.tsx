import { useEffect, useState } from 'react';
import { ArrowLeft, Eye, EyeOff, Server } from 'lucide-react';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import { useMobileApp } from '../state/MobileContext';

type Mode = 'code' | 'password' | 'register';

function formatHost(url: string): string {
  const clean = url.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return clean || 'capsio.cloud';
}

export function MobileSignIn() {
  const { backend, session, onSignedIn } = useMobileApp();
  const [mode, setMode] = useState<Mode>('code');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showServer, setShowServer] = useState(false);
  const [endpoint, setEndpoint] = useState(session?.endpoint ?? 'https://capsio.cloud');

  useEffect(() => {
    if (session?.endpoint) setEndpoint(session.endpoint);
  }, [session?.endpoint]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setTimeout(() => setCountdown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  function switchMode(next: Mode) {
    setMode(next);
    setError('');
  }

  async function handleSendCode() {
    if (!phone.trim() || countdown > 0 || busy) return;
    setError('');
    setBusy(true);
    try {
      await backend.sendCode(phone.trim());
      setCountdown(60);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (showServer && endpoint.trim() && endpoint.trim() !== session?.endpoint) {
        await backend.setEndpoint(endpoint.trim());
      }
      const next =
        mode === 'code'
          ? await backend.signInCode(phone.trim(), code.trim())
          : mode === 'password'
            ? await backend.signInPassword(phone.trim(), password)
            : await backend.register(phone.trim(), code.trim(), password);
      await onSignedIn(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const isRegister = mode === 'register';

  return (
    <div className="cm-signin-screen">
      <div className="cm-signin-shell">
        {isRegister ? (
          <div className="cm-signin-back-row">
            <button
              type="button"
              className="cm-signin-back"
              onClick={() => switchMode('code')}
            >
              <ArrowLeft size={17} aria-hidden="true" />
              <span>{t('返回登录')}</span>
            </button>
          </div>
        ) : null}

        <div className="cm-signin-hero">
          <div className="cm-signin-logo" aria-hidden="true">
            <img
              src="/brand/capsio-icon.png"
              alt=""
              width={56}
              height={56}
              className="cm-app-icon"
              draggable={false}
            />
          </div>
          <h1>{isRegister ? t('创建 Capsio 账号') : t('欢迎回到 Capsio')}</h1>
          <p>
            {isRegister
              ? t('注册后即可在手机与 PC 间实时同步文献库、全文译文与笔记')
              : t('登录同一账号，与 PC 端双向同步文献、译文、高亮与实验记录')}
          </p>
        </div>

        {!isRegister ? (
          <div className="cm-segmented cm-segmented-2" role="tablist" aria-label={t('登录方式')}>
            {(
              [
                ['code', '验证码登录'],
                ['password', '密码登录'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={mode === id}
                className={mode === id ? 'is-active' : undefined}
                onClick={() => switchMode(id)}
              >
                {t(label)}
              </button>
            ))}
          </div>
        ) : null}

        <form className="cm-form cm-signin-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="cm-field">
            <span>{t('手机号')}</span>
            <div className="cm-input-shell">
              <span className="cm-input-prefix" aria-hidden="true">
                +86
              </span>
              <input
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder={t('输入 11 位手机号')}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
              />
            </div>
          </label>

          {mode !== 'password' ? (
            <label className="cm-field">
              <span>{t('短信验证码')}</span>
              <div className="cm-input-shell">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder={t('6 位验证码')}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="cm-input-inline-action"
                  disabled={busy || countdown > 0 || !phone.trim()}
                  onClick={() => void handleSendCode()}
                >
                  {countdown > 0 ? `${countdown}s` : t('获取验证码')}
                </button>
              </div>
            </label>
          ) : null}

          {mode !== 'code' ? (
            <label className="cm-field">
              <span>{t('密码')}</span>
              <div className="cm-input-shell">
                <input
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={isRegister ? 'new-password' : 'current-password'}
                  placeholder={isRegister ? t('设置至少 8 位密码') : t('输入登录密码')}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="cm-input-icon-btn"
                  aria-label={showPassword ? t('隐藏密码') : t('显示密码')}
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </label>
          ) : null}

          {showServer ? (
            <label className="cm-field">
              <span>{t('同步服务器地址')}</span>
              <div className="cm-input-shell">
                <input
                  type="url"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="https://capsio.cloud"
                />
              </div>
            </label>
          ) : null}

          {error ? (
            <p className="cm-form-error" role="alert">
              {error}
            </p>
          ) : null}

          <button type="submit" className="cm-btn-primary cm-signin-submit" disabled={busy}>
            {busy ? t('正在登录…') : isRegister ? t('注册并进入工作区') : t('登录 Capsio')}
          </button>
        </form>

        <div className="cm-signin-switch">
          <span>{isRegister ? t('已有 Capsio 账号？') : t('还没有 Capsio 账号？')}</span>
          <button
            type="button"
            className="cm-signin-switch-btn"
            onClick={() => switchMode(isRegister ? 'code' : 'register')}
          >
            {isRegister ? t('立即登录') : t('注册账号')}
          </button>
        </div>

        <footer className="cm-signin-footer">
          <button
            type="button"
            className={`cm-server-pill${showServer ? ' is-open' : ''}`}
            onClick={() => setShowServer((v) => !v)}
          >
            <Server size={13} aria-hidden="true" />
            <span>
              {showServer
                ? t('收起服务器设置')
                : `${t('同步服务器')} · ${formatHost(endpoint)}`}
            </span>
          </button>
        </footer>
      </div>
    </div>
  );
}
