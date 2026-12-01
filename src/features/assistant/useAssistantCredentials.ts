import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { AIProtocol } from '../../domain/workspace';
import { collaboration } from '../../platform/collaboration';
import {
  credentialSlot,
  nativeCredentials,
  type CredentialBackend,
} from '../../platform/credentials';
import { on, type AppEvents } from '../../platform/events';
import { isTauri } from '../../platform/native';
import type { AISettings } from './model';

/**
 * Manages API keys / official model tokens for the active model connection,
 * caches credentials per endpoint slot, redacts keys from error messages, and
 * tracks official point balance before/after a turn.
 */
export function useAssistantCredentials({
  settings,
  credentials,
  pending,
  onError,
}: {
  settings: AISettings;
  credentials: CredentialBackend;
  pending: boolean;
  onError(message: string): void;
}) {
  const [officialEndpoint, setOfficialEndpoint] = useState('');
  const [credential, setCredential] = useState({ slot: '', key: '', stored: false });
  const selectedSlot = credentialSlot(settings.provider, settings.endpoint);
  const officialModel = settings.serviceId === 'capsio';
  // A key belongs to its endpoint even during an asynchronous session switch.
  const apiKey = credential.slot === selectedSlot ? credential.key : '';
  const keyStored = credential.slot === selectedSlot && credential.stored;
  const credentialsReady = officialModel
    ? credential.slot === selectedSlot && !!credential.key
    : credential.slot === selectedSlot ||
      settings.provider === 'ollama' ||
      settings.provider === 'chatgpt';
  // Nothing to answer with yet: no model chosen, or the official one while signed out.
  const needsModel =
    !settings.model.trim() ||
    !settings.endpoint.trim() ||
    (officialModel && credential.slot === selectedSlot && !credential.key);

  // Keys read back once per provider endpoint; a second open of the dialog must
  // not wait on the disk again.
  const keyCache = useRef(new Map<string, string>());
  const keyTicket = useRef(0);
  const savingKey = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const safeError = useCallback(
    (reason: unknown) => {
      const message = errorMessage(reason);
      return apiKey ? message.split(apiKey).join(t('[已隐藏密钥]')) : message;
    },
    [apiKey],
  );

  const recallKey = useCallback(
    async (provider: AIProtocol, endpoint: string, serviceId?: string) => {
      const slot = credentialSlot(provider, endpoint);
      if (serviceId === 'capsio') {
        const token = await collaboration.modelToken();
        keyCache.current.set(slot, token);
        return token;
      }
      if (provider === 'chatgpt') return '';
      const remembered = keyCache.current.get(slot);
      if (remembered !== undefined) return remembered;
      if (credentials === nativeCredentials && !isTauri()) return '';
      const stored = (await credentials.load({ provider, endpoint: endpoint.trim() })) ?? '';
      keyCache.current.set(slot, stored);
      return stored;
    },
    [credentials],
  );

  // A saved key has to survive a restart, so fill the field from this machine
  // instead of asking for it again.
  useEffect(() => {
    let active = true;
    const ticket = ++keyTicket.current;
    void recallKey(settings.provider, settings.endpoint, settings.serviceId)
      .then((stored) => {
        if (active && ticket === keyTicket.current)
          setCredential({ slot: selectedSlot, key: stored, stored: !!stored });
      })
      .catch((reason) => {
        if (!active || ticket !== keyTicket.current) return;
        setCredential({ slot: selectedSlot, key: '', stored: false });
        onErrorRef.current(safeError(reason));
      });
    return () => {
      active = false;
    };
  }, [
    recallKey,
    settings.provider,
    settings.endpoint,
    settings.serviceId,
    selectedSlot,
    safeError,
  ]);

  // Settings or another panel saved a different key for an endpoint: read it again instead of
  // keeping the one this panel remembered.
  useEffect(() => {
    const changed = (detail: AppEvents['capsio-connection-key-changed']) => {
      if (savingKey.current) return;
      const slot = credentialSlot(detail.provider, detail.endpoint);
      keyCache.current.delete(slot);
      if (slot !== selectedSlot || settings.serviceId === 'capsio') return;
      const ticket = ++keyTicket.current;
      void recallKey(settings.provider, settings.endpoint, settings.serviceId)
        .then((stored) => {
          if (ticket === keyTicket.current) setCredential({ slot, key: stored, stored: !!stored });
        })
        .catch(() => {
          /* The key is read again the next time the connection changes. */
        });
    };
    return on('capsio-connection-key-changed', changed);
  }, [recallKey, selectedSlot, settings.provider, settings.endpoint, settings.serviceId]);

  useEffect(() => {
    void collaboration
      .status()
      .then((current) => setOfficialEndpoint(current.endpoint))
      .catch((reason) => {
        if (isTauri()) onErrorRef.current(safeError(reason));
      });
  }, [safeError]);

  // Points a turn on the official models used: the balance before and after it.
  // Turns running at the same time in other conversations are counted together.
  const [turnPoints, setTurnPoints] = useState<{
    before: number | null;
    spent?: number;
    left?: number;
  }>({
    before: null,
  });
  const wasPending = useRef(false);
  useEffect(() => {
    if (!officialModel || !isTauri() || pending === wasPending.current) return;
    wasPending.current = pending;
    let alive = true;
    void collaboration
      .billing()
      .then(({ balance }) => {
        if (!alive) return;
        setTurnPoints((current) =>
          pending
            ? { before: balance }
            : current.before === null
              ? { before: null, left: balance }
              : { before: null, spent: Math.max(0, current.before - balance), left: balance },
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pending, officialModel]);

  async function reconnectOfficial(onAfter?: () => void) {
    try {
      const token = await collaboration.modelToken(true);
      keyCache.current.set(selectedSlot, token);
      setCredential({ slot: selectedSlot, key: token, stored: true });
      onAfter?.();
      onErrorRef.current('');
    } catch (reason) {
      onErrorRef.current(safeError(reason));
    }
  }

  return {
    officialEndpoint,
    officialModel,
    selectedSlot,
    apiKey,
    keyStored,
    credentialsReady,
    needsModel,
    keyCache,
    savingKey,
    setCredential,
    safeError,
    recallKey,
    turnPoints,
    reconnectOfficial,
  };
}
