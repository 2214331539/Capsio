import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, RefreshCw } from 'lucide-react';
import { t } from '../i18n';
import { usePreferences } from '../i18n/preferences';
import { applyAppearance } from '../platform/appearance';
import type { MobileBackend, MobilePaper } from '../platform/mobile';
import { FeedbackSheet } from './components/FeedbackSheet';
import { OutboxSheet } from './components/OutboxSheet';
import { ShareImportSheet } from './components/ShareImportSheet';
import { useViewportMode } from './hooks/useViewportMode';
import { MobileShell, type MobileTabId } from './shell/MobileShell';
import { MobileProvider, useMobileApp } from './state/MobileContext';
import { installMobileErrorReporter, recordMobileBreadcrumb } from './utils/errorReporter';
import { MobileAssistant } from './views/MobileAssistant';
import { MobileDiscover } from './views/MobileDiscover';
import { MobileDocuments } from './views/MobileDocuments';
import { MobileLiterature } from './views/MobileLiterature';
import { MobileProfile } from './views/MobileProfile';
import { MobileReader } from './views/MobileReader';
import { MobileSignIn } from './views/MobileSignIn';

function MobileRouter() {
  const prefs = usePreferences();
  useEffect(() => {
    const media =
      typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
    const sync = () => applyAppearance(prefs, media?.matches ?? false);
    sync();
    media?.addEventListener?.('change', sync);
    return () => media?.removeEventListener?.('change', sync);
  }, [prefs]);
  const viewport = useViewportMode();
  const { backend, session, loading, pendingShare, outbox, updateInfo } = useMobileApp();
  const [activeTab, setActiveTab] = useState<MobileTabId>('literature');
  const [outboxOpen, setOutboxOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [openedPaper, setOpenedPaper] = useState<{
    paper: MobilePaper;
    mode: 'original' | 'translation';
  } | null>(null);

  const reportContextRef = useRef({
    endpoint: session?.endpoint || 'https://capsio.cloud',
    version: updateInfo?.currentVersion || '0.6.0-alpha.8',
    clientId: session?.clientId || '',
    route: `mobile:${activeTab}`,
  });
  reportContextRef.current = {
    endpoint: session?.endpoint || 'https://capsio.cloud',
    version: updateInfo?.currentVersion || '0.6.0-alpha.8',
    clientId: session?.clientId || '',
    route: openedPaper ? `mobile:reader:${openedPaper.mode}` : `mobile:${activeTab}`,
  };

  useEffect(() => {
    return installMobileErrorReporter({
      getEndpoint: () => reportContextRef.current.endpoint,
      getVersion: () => reportContextRef.current.version,
      getClientId: () => reportContextRef.current.clientId,
      getRoute: () => reportContextRef.current.route,
    });
  }, []);

  useEffect(() => {
    recordMobileBreadcrumb(
      'navigation',
      openedPaper ? `reader:${openedPaper.mode}` : `tab:${activeTab}`,
    );
  }, [activeTab, openedPaper]);

  const conflictCount = outbox.filter((item) => item.status === 'conflict').length;
  const showUpdateBanner =
    !!updateInfo?.updateAvailable && (!updateDismissed || updateInfo.updateRequired);

  if (loading) {
    return (
      <div className="cm-splash">
        <img
          src="/brand/capsio-icon.png"
          alt="Capsio"
          width={60}
          height={60}
          className="cm-splash-logo"
          draggable={false}
        />
        <span className="cm-splash-name">Capsio</span>
        <RefreshCw size={18} className="cm-spin cm-splash-spinner" aria-hidden="true" />
      </div>
    );
  }

  if (!session?.authenticated) {
    return <MobileSignIn />;
  }

  return (
    <>
      {openedPaper ? (
        <MobileReader
          paper={openedPaper.paper}
          viewport={viewport}
          initialMode={openedPaper.mode}
          onClose={() => setOpenedPaper(null)}
        />
      ) : (
        <MobileShell viewport={viewport} activeTab={activeTab} onSelectTab={setActiveTab}>
          {showUpdateBanner && updateInfo ? (
            <div className="cm-update-banner" role="status">
              <button
                type="button"
                className="cm-update-banner-main"
                onClick={() => {
                  if (updateInfo.downloadUrl) {
                    void backend.openExternalUrl(updateInfo.downloadUrl);
                  } else {
                    setActiveTab('profile');
                  }
                }}
              >
                <Download size={14} />
                <span>
                  {updateInfo.updateRequired
                    ? t('当前版本过旧，请升级至 {version}', {
                        version: updateInfo.latestVersion ?? updateInfo.minimumVersion ?? '',
                      })
                    : t('发现 Capsio 新版本 {version}，点击下载更新', {
                        version: updateInfo.latestVersion ?? '',
                      })}
                </span>
              </button>
              {!updateInfo.updateRequired ? (
                <button
                  type="button"
                  className="cm-update-banner-close"
                  aria-label={t('稍后提醒')}
                  onClick={() => setUpdateDismissed(true)}
                >
                  ×
                </button>
              ) : null}
            </div>
          ) : null}

          {conflictCount > 0 ? (
            <button
              type="button"
              className="cm-conflict-banner"
              onClick={() => setOutboxOpen(true)}
            >
              <AlertTriangle size={15} />
              <span>{t('有 {count} 项同步冲突等待处理，点此查看', { count: conflictCount })}</span>
            </button>
          ) : null}

          {activeTab === 'literature' ? (
            <MobileLiterature
              onOpenPaper={(paper, mode = 'original') => setOpenedPaper({ paper, mode })}
            />
          ) : activeTab === 'discover' ? (
            <MobileDiscover />
          ) : activeTab === 'documents' ? (
            <MobileDocuments />
          ) : activeTab === 'assistant' ? (
            <MobileAssistant />
          ) : (
            <MobileProfile
              onOpenOutbox={() => setOutboxOpen(true)}
              onOpenFeedback={() => setFeedbackOpen(true)}
            />
          )}
        </MobileShell>
      )}

      <ShareImportSheet open={!!pendingShare} share={pendingShare} onClose={() => {}} />
      <OutboxSheet open={outboxOpen} onClose={() => setOutboxOpen(false)} />
      <FeedbackSheet
        open={feedbackOpen}
        route={openedPaper ? `mobile:reader:${openedPaper.mode}` : `mobile:${activeTab}`}
        onClose={() => setFeedbackOpen(false)}
      />
    </>
  );
}

export function MobileApp({ backend }: { backend?: MobileBackend }) {
  return (
    <MobileProvider {...(backend ? { backend } : {})}>
      <MobileRouter />
    </MobileProvider>
  );
}
