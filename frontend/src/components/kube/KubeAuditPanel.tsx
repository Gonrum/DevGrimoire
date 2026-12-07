import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, KubeAuditRow } from '../../api/client';
import { errorMessage } from '../../lib/narrow';
import Button from '../ui/Button';

interface Props {
  clusterId: string;
}

const PAGE = 100;

/**
 * Audit log of one cluster (K3, T-495): every access — reads, writes,
 * terminal sessions — newest first, including rejected and failed actions.
 * The backend checks cluster access before it reads and never returns the
 * kubeconfig. Loaded on mount and on demand; no polling.
 */
export function KubeAuditPanel({ clusterId }: Props) {
  const { t, i18n } = useTranslation();
  const dateLocale = i18n.language === 'de' ? 'de-DE' : 'en-US';
  const [items, setItems] = useState<KubeAuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (offset: number) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listKubeAudit(clusterId, { limit: PAGE, offset });
      setItems((prev) => (offset === 0 ? res.items : [...prev, ...res.items]));
      setTotal(res.total);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [clusterId]);

  useEffect(() => {
    void (async () => { await load(0); })();
  }, [load]);

  const target = (r: KubeAuditRow) => [r.resource, r.name].filter(Boolean).join(' / ') || '—';

  return (
    <div>
      <div className="mb-2 flex items-center gap-3">
        <h3 className="text-sm font-medium text-gray-200">{t('kube.audit.title')}</h3>
        {loading && <span className="text-xs text-gray-500">{t('kube.view.loading')}</span>}
        {!loading && total > 0 && (
          <span className="text-xs text-gray-500">{t('kube.audit.total', { shown: items.length, total })}</span>
        )}
        <Button type="button" variant="secondary" size="xs" className="ml-auto" onClick={() => { void load(0); }}>
          {t('kube.view.refresh')}
        </Button>
      </div>
      <p className="mb-2 text-xs text-gray-500">{t('kube.audit.hint')}</p>
      {error && <p className="mb-2 text-xs text-red-400">{error}</p>}
      {!error && !loading && items.length === 0 ? (
        <p className="text-xs text-gray-500">{t('kube.audit.empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs" data-testid="kube-audit-table">
            <thead className="text-gray-500">
              <tr>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.at')}</th>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.source')}</th>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.action')}</th>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.resource')}</th>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.namespace')}</th>
                <th className="py-1 pr-3 font-normal">{t('kube.audit.duration')}</th>
                <th className="py-1 font-normal">{t('kube.audit.error')}</th>
              </tr>
            </thead>
            <tbody className="text-gray-300">
              {items.map((r, i) => (
                <tr key={`${r.at}:${i}`} className="border-t border-gray-800 align-top">
                  <td className="whitespace-nowrap py-1 pr-3 text-gray-400">{new Date(r.at).toLocaleString(dateLocale)}</td>
                  <td className="py-1 pr-3">{r.sourceContext}</td>
                  <td className="whitespace-nowrap py-1 pr-3">
                    {r.verb ? `${r.action} · ${r.verb}` : r.action}
                  </td>
                  <td className="py-1 pr-3">{target(r)}</td>
                  <td className="py-1 pr-3">{r.namespace ?? '—'}</td>
                  <td className="whitespace-nowrap py-1 pr-3 text-gray-400">
                    {typeof r.durationMs === 'number' ? `${r.durationMs} ms` : '—'}
                  </td>
                  <td className={`py-1 ${r.errorMsg ? 'text-amber-300' : 'text-emerald-400'}`}>
                    {r.errorMsg ?? t('kube.audit.ok')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length < total && (
            <Button
              type="button" variant="ghost" size="xs" className="mt-2"
              disabled={loading} onClick={() => { void load(items.length); }}
            >
              {t('kube.audit.more')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
