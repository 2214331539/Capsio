import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { usePreferences } from '../i18n/preferences';
import { applyAppearance } from '../platform/appearance';
import type { MobileBackend, MobilePaper } from '../platform/mobile';
import { useViewportMode } from './hooks/useViewportMode';
import { MobileShell, type MobileTabId } from './shell/MobileShell';
import { MobileProvider, useMobileApp } from './state/MobileContext';
import { MobileAssistant } from './views/MobileAssistant';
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
  const { session, loading } = useMobileApp();
  const [activeTab, setActiveTab] = useState<MobileTabId>('literature');
  const [openedPaper, setOpenedPaper] = useState<{
    paper: MobilePaper;
    mode: 'original' | 'translation';
  } | null>(null);

  if (loading) {
    return (
      <div className="cm-splash">
        <RefreshCw size={24} className="cm-spin" />
      </div>
    );
  }

  if (!session?.authenticated) {
    return <MobileSignIn />;
  }

  if (openedPaper) {
    return (
      <MobileReader
        paper={openedPaper.paper}
        viewport={viewport}
        initialMode={openedPaper.mode}
        onClose={() => setOpenedPaper(null)}
      />
    );
  }

  return (
    <MobileShell viewport={viewport} activeTab={activeTab} onSelectTab={setActiveTab}>
      {activeTab === 'literature' ? (
        <MobileLiterature
          onOpenPaper={(paper, mode = 'original') => setOpenedPaper({ paper, mode })}
        />
      ) : activeTab === 'documents' ? (
        <MobileDocuments />
      ) : activeTab === 'assistant' ? (
        <MobileAssistant />
      ) : (
        <MobileProfile />
      )}
    </MobileShell>
  );
}

export function MobileApp({ backend }: { backend?: MobileBackend }) {
  return (
    <MobileProvider {...(backend ? { backend } : {})}>
      <MobileRouter />
    </MobileProvider>
  );
}
