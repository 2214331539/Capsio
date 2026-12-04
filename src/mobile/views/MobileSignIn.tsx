import { useEffect, useState } from 'react';
import { BrandMark } from '../../components/layout/BrandMark';
import { errorMessage } from '../../domain/errors';
import { t } from '../../i18n';
import { useMobileApp } from '../state/MobileContext';

type Mode = 'code' | 'password' | 'register';

export function MobileSignIn() {
  const { backend, session, onSignedIn } = useMobileApp();
  const [mode, setMode] = useState<Mode>('code');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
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

  return (
    <div className="cm-signin-screen">
      <div className="cm-signin-card">
        <div className="cm-signin-brand">
          <BrandMark />
          <div>
            <h1>Capsio</h1>
            <p>{t('登录同一账号，与 PC 端双向同步文献、译文、高亮与笔记')}</p>
          </div>
        </div>

        <div className="cm-segmented" role="tablist" aria-label={t('登录方式')}>
          {(
            [
              ['code', '验证码登录'],
              ['password', '密码登录'],
              ['register', '注册账号'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              className={mode === id ? 'is-active' : undefined}
              onClick={() => {
                setMode(id);
                setError('');
              }}
            >
              {t(label)}
            </button>
          ))}
        </div>

        <form className="cm-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="cm-field">
            <span>{t('手机号')}</span>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder={t('输入 11 位手机号')}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              required
            />
          </label>

          {mode !== 'password' ? (
            <label className="cm-field">
              <span>{t('短信验证码')}</span>
              <div className="cm-code-row">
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
                  className="cm-btn-secondary"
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
              <input
                type="password"
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                placeholder={mode === 'register' ? t('设置至少 8 位密码') : t('输入登录密码')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </label>
          ) : null}

          {showServer ? (
            <label className="cm-field">
              <span>{t('同步服务器地址')}</span>
              <input
                type="url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://capsio.cloud"
              />
            </label>
          ) : null}

          {error ? (
            <p className="cm-form-error" role="alert">
              {error}
            </p>
          ) : null}

          <button type="submit" className="cm-btn-primary" disabled={busy}>
            {busy ? t('正在登录…') : mode === 'register' ? t('注册并进入工作区') : t('登录 Capsio')}
          </button>
        </form>

        <button type="button" className="cm-link-muted" onClick={() => setShowServer((v) => !v)}>
          {showServer ? t('隐藏服务器设置') : t('自定义同步服务器')}
        </button>
      </div>
    </div>
  );
}
