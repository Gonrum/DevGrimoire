import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ReplicationMergeEntry, ReplicationRealtimeStatus as RealtimeStatus } from '../api/client';
import { wsEventBus, isProjectChangeEvent } from '../api/wsEventBus';

type Light = 'green' | 'yellow' | 'gray';

// Full class strings: Tailwind only ships classes it can see.
const DOT: Record<Light, string> = {
  green: 'bg-emerald-400',
  yellow: 'bg-amber-400',
  gray: 'bg-gray-500',
};

function lightOf(s: RealtimeStatus): Light {
  if (s.state === 'connected' || s.serverClients > 0) return 'green';
  if (s.enabled) return 'yellow';
  return 'gray';
}

/**
 * Real-time indicator + status line of the replication page (M-41, T-370):
 * green = wake-up socket up (outgoing to the peer, or a peer holds ours),
 * yellow = switched on but (re)connecting, gray = off. The line shows the last
 * wake-up, the last catch-up, LWW skips and the recent merges.
 */
export default function ReplicationRealtimeStatus() {
  const { t, i18n } = useTranslation();
  const dateLocale = i18n.language === 'de' ? 'de-DE' : 'en-US';
  const [status, setStatus] = useState<RealtimeStatus | null>(null);
  const [merges, setMerges] = useState<ReplicationMergeEntry[] | null>(null);
  const [showMerges, setShowMerges] = useState(false);

  const refresh = useCallback(() => {
    api.replication.getRealtime().then(setStatus).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    // The socket state is process-local and changes without a status event
    // (reconnect, backoff), so it is also polled slowly.
    const timer = window.setInterval(refresh, 15_000);
    const unsub = wsEventBus.subscribe({ kind: 'global' }, (event) => {
      if (isProjectChangeEvent(event) && event.entity === 'replication-status') refresh();
    });
    return () => {
      window.clearInterval(timer);
      unsub();
    };
  }, [refresh]);

  const toggleMerges = () => {
    const next = !showMerges;
    setShowMerges(next);
    if (next) api.replication.listMerges().then(setMerges).catch(() => setMerges([]));
  };

  if (!status) return null;
  const light = lightOf(status);
  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(dateLocale) : '–');
  const catchUp = [status.lastSyncCycle, status.lastPull]
    .filter((v): v is string => !!v)
    .sort()
    .pop() ?? null;

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-4" data-testid="repl-realtime">
      <div className="flex items-center gap-2 mb-2">
        <span className={`inline-block w-2.5 h-2.5 rounded-full ${DOT[light]}`} aria-hidden="true" />
        <h2 className="text-sm font-medium text-gray-300">{t('replication.realtimeTitle')}</h2>
        <span className="text-xs text-gray-400">{t(`replication.realtimeState.${light}`)}</span>
        {status.state === 'backoff' && status.nextRetryAt && (
          <span className="text-xs text-gray-500">
            {t('replication.realtimeRetry', { time: new Date(status.nextRetryAt).toLocaleTimeString(dateLocale) })}
          </span>
        )}
      </div>
      <dl className="grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-1 text-xs">
        <div><dt className="inline text-gray-500">{t('replication.realtimeLastWake')}:</dt> <dd className="inline text-gray-300">{fmt(status.lastWakeAt)}</dd></div>
        <div><dt className="inline text-gray-500">{t('replication.realtimeCatchUp')}:</dt> <dd className="inline text-gray-300">{fmt(catchUp)}</dd></div>
        <div><dt className="inline text-gray-500">{t('replication.realtimeLwwSkips')}:</dt> <dd className="inline text-gray-300">{status.lwwSkips}</dd></div>
        <div><dt className="inline text-gray-500">{t('replication.realtimeListeners')}:</dt> <dd className="inline text-gray-300">{status.serverClients}</dd></div>
        <div>
          <dt className="inline text-gray-500">{t('replication.realtimeMerges')}:</dt>{' '}
          <dd className="inline">
            <button type="button" onClick={toggleMerges} className="text-gray-300 underline decoration-dotted hover:text-cyan-300">
              {status.merges}
              {status.conflicts > 0 && <span className="text-amber-300"> · {t('replication.realtimeConflicts', { count: status.conflicts })}</span>}
            </button>
          </dd>
        </div>
      </dl>
      {status.lastError && status.state !== 'connected' && (
        <p className="text-xs text-amber-300 mt-2">{status.lastError}</p>
      )}
      {showMerges && (
        <div className="mt-3 border-t border-gray-800 pt-2">
          {!merges ? (
            <p className="text-xs text-gray-600">{t('common.loading')}</p>
          ) : merges.length === 0 ? (
            <p className="text-xs text-gray-600">{t('replication.mergesEmpty')}</p>
          ) : (
            <ul className="space-y-1 text-xs max-h-48 overflow-y-auto">
              {merges.map((m) => (
                <li key={`${m.kind}:${m.fromId}:${m.createdAt ?? ''}`} className="flex gap-2">
                  <span className={m.action === 'conflict' ? 'text-amber-300' : 'text-emerald-400'}>
                    {t(`replication.mergeAction.${m.action}`)}
                  </span>
                  <span className="text-gray-300 truncate">{m.kind}: {m.name}</span>
                  <span className="text-gray-600 ml-auto shrink-0">{fmt(m.createdAt ?? null)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
