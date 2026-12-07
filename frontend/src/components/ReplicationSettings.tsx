import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ReplicationConfig, ReplicationStatus } from '../api/client';
import { errorMessage, optionOr } from '../lib/narrow';
import { wsEventBus, isProjectChangeEvent } from '../api/wsEventBus';
import Button from './ui/Button';
import ConfirmButton from './ui/ConfirmButton';
import ReplicationSyncStatus from './ReplicationSyncStatus';
import ReplicationScopePanel from './ReplicationScopePanel';
import ReplicationRemoteBrowser from './ReplicationRemoteBrowser';
import ReplicationRealtimeStatus from './ReplicationRealtimeStatus';

/*
 * Laufzeit-Whitelists der beiden `<select>`s. Vorher stand an beiden Stellen ein
 * Cast auf einen `string` — hier prüft `satisfies` die Literale gegen die Union
 * und `optionOr` fällt zur Laufzeit auf den aktuellen Wert zurück.
 */
const REPLICATION_ROLES = [
  'standalone', 'master', 'slave', 'peer',
] as const satisfies readonly ReplicationConfig['role'][];

const REPLICATION_ENGINES = ['legacy', 'log'] as const;

export default function ReplicationSettings() {
  const { t, i18n } = useTranslation();
  const dateLocale = i18n.language === 'de' ? 'de-DE' : 'en-US';

  const [config, setConfig] = useState<ReplicationConfig | null>(null);
  const [status, setStatus] = useState<ReplicationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Editable fields
  const [role, setRole] = useState<ReplicationConfig['role']>('standalone');
  const [slaveUrl, setSlaveUrl] = useState('');
  const [slaveApiKey, setSlaveApiKey] = useState('');
  const [peerUrl, setPeerUrl] = useState('');
  const [peerApiKey, setPeerApiKey] = useState('');
  const [fullSyncCron, setFullSyncCron] = useState('0 3 * * *');
  const [engine, setEngine] = useState<'legacy' | 'log'>('legacy');

  const [realtime, setRealtime] = useState(false);
  /** Bumped after a remote change so the local scope list reloads. */
  const [scopeVersion, setScopeVersion] = useState(0);
  const reportError = useCallback((msg: string) => setError(msg), []);
  const reportSuccess = useCallback((msg: string) => {
    setSuccess(msg);
    setTimeout(() => setSuccess(null), 4000);
  }, []);
  const bumpScope = useCallback(() => {
    // The peer's re-send needs a moment before a new container exists here.
    setTimeout(() => setScopeVersion((v) => v + 1), 2500);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [cfg, sts] = await Promise.all([
        api.replication.getConfig(),
        api.replication.getStatus(),
      ]);
      setConfig(cfg);
      setStatus(sts);
      setRole(cfg.role);
      setSlaveUrl(cfg.slaveUrl || '');
      setSlaveApiKey('');
      setPeerUrl(cfg.peerUrl || '');
      setPeerApiKey('');
      setFullSyncCron(cfg.fullSyncCron);
      setEngine(cfg.engine ?? 'legacy');
      setRealtime(cfg.realtime ?? false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  /*
   * Der Fetch steckt in einer eigenen async-Funktion, damit der Effekt-Body
   * selbst nichts synchron setzt (`react-hooks/set-state-in-effect`). `load`
   * ist `useCallback`-stabil, die vollstaendige Dep-Liste laeuft also nicht
   * im Kreis.
   */
  useEffect(() => {
    void (async () => { await load(); })();
  }, [load]);

  // T-351: Live-Push statt 5s-Polling. Backend emittet `replication-status`
  // bei Statuswechsel (push/pull/full-sync, Queue-Mutation, Config-Save).
  // Tab-visible-Refresh fängt verpasste Events ab (Reconnect-Gap, kalter Start).
  const refetchTimer = useRef<number | null>(null);
  useEffect(() => {
    if (role === 'standalone') return;

    const refetch = () => {
      api.replication.getStatus().then(setStatus).catch(() => {});
    };
    // Debounce auf 300ms — Backend kann während Push/Pull-Bursts mehrere
    // Events feuern (Enqueue + processQueue + lastSync). Ein einziger
    // /status-Call reicht.
    const scheduleRefetch = () => {
      if (refetchTimer.current !== null) return;
      refetchTimer.current = window.setTimeout(() => {
        refetchTimer.current = null;
        refetch();
      }, 300);
    };

    const unsub = wsEventBus.subscribe({ kind: 'global' }, (event) => {
      if (isProjectChangeEvent(event) && event.entity === 'replication-status') {
        scheduleRefetch();
      }
    });

    const onVisible = () => {
      if (document.visibilityState === 'visible') refetch();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      unsub();
      document.removeEventListener('visibilitychange', onVisible);
      if (refetchTimer.current !== null) {
        window.clearTimeout(refetchTimer.current);
        refetchTimer.current = null;
      }
    };
  }, [role]);

  const save = async () => {
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const data: Partial<ReplicationConfig> = { role, fullSyncCron };
      if (role === 'master') {
        data.slaveUrl = slaveUrl;
        if (slaveApiKey) data.slaveApiKey = slaveApiKey;
      } else if (role === 'peer') {
        data.peerUrl = peerUrl;
        if (peerApiKey) data.peerApiKey = peerApiKey;
        data.realtime = realtime;
      }
      const updated = await api.replication.updateConfig(data);
      setConfig(updated);
      setSuccess(t('common.saved'));
      setTimeout(() => setSuccess(null), 3000);
      // Refresh status
      api.replication.getStatus().then(setStatus).catch(() => {});
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    setError(null);
    setSuccess(null);
    try {
      const result = await api.replication.testConnection();
      if (result.success) {
        setSuccess(`${t('replication.connectionOk')} (${result.latency}ms)`);
      } else {
        setError(`${t('replication.connectionFailed')}: ${result.error || 'Unknown'}`);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const triggerSync = async () => {
    try {
      await api.replication.triggerFullSync();
      setSuccess(t('replication.syncStarted'));
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const triggerPull = async () => {
    setError(null);
    setSuccess(null);
    try {
      const result = await api.replication.triggerPull();
      if (result.error) {
        setError(`${t('replication.pullFailed')}: ${result.error}`);
      } else {
        setSuccess(t('replication.pullDone', {
          applied: result.applied,
          skipped: result.skipped,
        }));
        setTimeout(() => setSuccess(null), 5000);
        api.replication.getStatus().then(setStatus).catch(() => {});
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const promote = async () => {
    try {
      await api.replication.promote();
      setSuccess(t('replication.promoted'));
      // `load` meldet eigene Fehler ueber `setError` — hier ist nichts nachzureichen.
      void load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const clearFailed = async () => {
    try {
      const result = await api.replication.clearFailed();
      setSuccess(`${result.cleared} ${t('replication.cleared')}`);
      api.replication.getStatus().then(setStatus).catch(() => {});
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const changeEngine = async (next: 'legacy' | 'log') => {
    const prev = engine;
    setEngine(next); // optimistic
    setError(null);
    try {
      const updated = await api.replication.updateConfig({ engine: next });
      setConfig(updated);
      setSuccess(t('replication.engineSaved'));
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      setEngine(prev); // roll back
      setError(errorMessage(err));
    }
  };

  if (loading) return <p className="text-gray-500 py-10 text-center">{t('common.loading')}</p>;

  return (
    <div className="space-y-6">
      <p className="text-gray-400">{t('replication.description')}</p>

      {error && (
        <div className="bg-red-900/50 border border-red-700 text-red-300 px-4 py-2 rounded-sm">
          {error}
        </div>
      )}
      {success && (
        <div className="bg-green-900/30 border border-green-700 text-green-300 px-4 py-2 rounded-sm">
          {success}
        </div>
      )}

      {/* Role Selector */}
      <div className="bg-gray-900 border border-gray-700 rounded-lg p-4">
        <h2 className="text-sm font-medium text-gray-300 mb-3">{t('replication.role')}</h2>
        <select
          value={role}
          onChange={(e) => setRole(optionOr(e.target.value, REPLICATION_ROLES, role))}
          className="bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
        >
          <option value="standalone">Standalone</option>
          <option value="master">Master</option>
          <option value="slave">Slave</option>
          <option value="peer">{t('replication.rolePeer')}</option>
        </select>
        {role === 'peer' && (
          <p className="text-xs text-gray-500 mt-2">{t('replication.peerHint')}</p>
        )}
      </div>

      {/* Engine selector (Plan 4 cutover) */}
      {role !== 'standalone' && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-4">
          <h2 className="text-sm font-medium text-gray-300 mb-3">{t('replication.engineTitle')}</h2>
          <select
            value={engine}
            onChange={(e) => { void changeEngine(optionOr(e.target.value, REPLICATION_ENGINES, engine)); }}
            className="bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
          >
            <option value="legacy">{t('replication.engineLegacy')}</option>
            <option value="log">{t('replication.engineLog')}</option>
          </select>
          <p className="text-xs text-gray-500 mt-2">{t('replication.engineHint')}</p>
        </div>
      )}

      {/* Master Config */}
      {role === 'master' && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-4 space-y-4">
          <h2 className="text-sm font-medium text-gray-300">{t('replication.masterConfig')}</h2>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.slaveUrl')}</label>
            <input
              type="text"
              value={slaveUrl}
              onChange={(e) => setSlaveUrl(e.target.value)}
              placeholder="https://backup.example.com"
              className="w-full bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.slaveApiKey')}</label>
            <input
              type="password"
              value={slaveApiKey}
              onChange={(e) => setSlaveApiKey(e.target.value)}
              placeholder={config?.slaveApiKey ? '***' : 'cv_...'}
              className="w-full bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.fullSyncCron')}</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={fullSyncCron}
                onChange={(e) => setFullSyncCron(e.target.value)}
                className="flex-1 bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm font-mono focus:outline-hidden focus:ring-1 focus:ring-violet-500"
              />
              <Button variant="secondary" size="sm" onClick={() => setFullSyncCron('0 3 * * *')}>
                3:00
              </Button>
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => { void testConnection(); }}>{t('replication.testConnection')}</Button>
            <Button variant="secondary" onClick={() => { void triggerSync(); }}>{t('replication.triggerSync')}</Button>
          </div>
        </div>
      )}

      {/* Peer Config */}
      {role === 'peer' && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-4 space-y-4">
          <h2 className="text-sm font-medium text-gray-300">{t('replication.peerConfig')}</h2>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.peerUrl')}</label>
            <input
              type="text"
              value={peerUrl}
              onChange={(e) => setPeerUrl(e.target.value)}
              placeholder="https://office.example.com"
              className="w-full bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.peerApiKey')}</label>
            <input
              type="password"
              value={peerApiKey}
              onChange={(e) => setPeerApiKey(e.target.value)}
              placeholder={config?.peerApiKey ? '***' : 'cv_...'}
              className="w-full bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">{t('replication.fullSyncCron')}</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={fullSyncCron}
                onChange={(e) => setFullSyncCron(e.target.value)}
                className="flex-1 bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-2 text-sm font-mono focus:outline-hidden focus:ring-1 focus:ring-violet-500"
              />
              <Button variant="secondary" size="sm" onClick={() => setFullSyncCron('0 3 * * *')}>
                3:00
              </Button>
            </div>
          </div>
          <label className="flex items-start gap-2 text-sm text-gray-300 cursor-pointer">
            <input
              type="checkbox"
              checked={realtime}
              onChange={(e) => setRealtime(e.target.checked)}
              className="mt-0.5 w-4 h-4 accent-violet-600"
            />
            <span>
              {t('replication.realtimeToggle')}
              <span className="block text-xs text-gray-500">{t('replication.realtimeToggleHint')}</span>
            </span>
          </label>
          <div className="flex gap-2 flex-wrap">
            <Button variant="primary" onClick={() => { void testConnection(); }}>{t('replication.testConnection')}</Button>
            <Button variant="secondary" onClick={() => { void triggerSync(); }}>{t('replication.triggerSync')}</Button>
            <Button variant="secondary" onClick={() => { void triggerPull(); }}>{t('replication.triggerPull')}</Button>
          </div>
          <p className="text-xs text-gray-500 mt-1">{t('replication.pullHint')}</p>
        </div>
      )}

      {/* Slave Info */}
      {role === 'slave' && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-4 space-y-4">
          <div className="bg-amber-900/30 border border-amber-700 text-amber-300 px-4 py-2 rounded-sm text-sm">
            {t('replication.readonlyWarning')}
          </div>
          {config?.masterUrl && (
            <div>
              <label className="block text-xs text-gray-500 mb-1">Master URL</label>
              <p className="text-sm text-gray-300 font-mono">{config.masterUrl}</p>
            </div>
          )}
          <ConfirmButton
            onConfirm={promote}
            label={t('replication.promote')}
            confirmLabel={t('replication.promoteConfirm')}
            variant="danger"
            confirmVariant="danger-solid"
            size="md"
          />
        </div>
      )}

      {/* Status Card */}
      {status && role !== 'standalone' && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-4">
          <h2 className="text-sm font-medium text-gray-300 mb-3">Status</h2>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <span className="text-gray-500">{t('replication.instanceId')}:</span>
              <span className="ml-2 text-gray-300 font-mono text-xs">{status.instanceId.slice(0, 8)}...</span>
            </div>
            {(role === 'master' || role === 'peer') && (
              <>
                <div>
                  <span className="text-gray-500">{t('replication.connection')}:</span>
                  <span className={`ml-2 ${status.connected ? 'text-green-400' : 'text-red-400'}`}>
                    {status.connected ? t('replication.connected') : t('replication.disconnected')}
                  </span>
                </div>
                <div>
                  <span className="text-gray-500">{t('replication.queue')}:</span>
                  <span className={`ml-2 ${status.queueSize === 0 ? 'text-emerald-400' : 'text-amber-300'}`}>
                    {status.queueSize}
                    {status.queueSize === 0 && (
                      <span className="ml-1 text-[10px] uppercase tracking-wide">{t('replication.synced')}</span>
                    )}
                  </span>
                </div>
                <div>
                  <span className="text-gray-500">{t('replication.failed')}:</span>
                  <span className={`ml-2 ${status.failedCount > 0 ? 'text-red-400' : 'text-gray-300'}`}>
                    {status.failedCount}
                  </span>
                  {status.failedCount > 0 && (
                    <Button variant="ghost" size="xs" className="ml-2" onClick={() => { void clearFailed(); }}>
                      {t('replication.clearFailed')}
                    </Button>
                  )}
                </div>
              </>
            )}
            <div>
              <span className="text-gray-500">{t('replication.lastSync')}:</span>
              <span className="ml-2 text-gray-300">
                {status.lastSync ? new Date(status.lastSync).toLocaleString(dateLocale) : '-'}
              </span>
            </div>
            <div>
              <span className="text-gray-500">{t('replication.lastFullSync')}:</span>
              <span className="ml-2 text-gray-300">
                {status.lastFullSync ? new Date(status.lastFullSync).toLocaleString(dateLocale) : '-'}
              </span>
            </div>
            {role === 'peer' && (
              <div>
                <span className="text-gray-500">{t('replication.lastPull')}:</span>
                <span className="ml-2 text-gray-300">
                  {status.lastPull ? new Date(status.lastPull).toLocaleString(dateLocale) : '-'}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Change-stream log engine: sync status + deadletter (Plan 3b–5) */}
      {role !== 'standalone' && <ReplicationSyncStatus />}

      {/* M-41: real-time indicator + status line */}
      {role !== 'standalone' && <ReplicationRealtimeStatus />}

      {/* M-41: direction per project and customer, grouped */}
      {role !== 'standalone' && <ReplicationScopePanel key={scopeVersion} onError={reportError} />}

      {/* M-41: counterparty's projects and customers, direction set from here */}
      {role !== 'standalone' && (role === 'master' ? !!slaveUrl : !!peerUrl) && (
        <ReplicationRemoteBrowser onError={reportError} onSuccess={reportSuccess} onChanged={bumpScope} />
      )}

      {/* Save Button */}
      <div className="flex gap-3">
        <Button variant="primary" size="lg" onClick={() => { void save(); }} disabled={saving}>
          {saving ? t('common.saving') : t('common.save')}
        </Button>
      </div>
    </div>
  );
}
