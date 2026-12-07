import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api, ReplicationCustomerEntry, ReplicationDirection, ReplicationProjectEntry,
} from '../api/client';
import { errorMessage } from '../lib/narrow';
import Button from './ui/Button';
import ReplicationDirectionSwitch from './ReplicationDirectionSwitch';

interface Props {
  onError: (msg: string) => void;
}

/**
 * Local control of what replicates in which direction (M-41, T-370).
 *
 * Grouped view: each customer with its own switch, its linked projects
 * indented below with their own switches; projects without a customer in a
 * separate group. The grouping is visual only — a customer's direction does
 * not change its projects' directions (and vice versa). A project linked to
 * several customers appears under each of them.
 */
export default function ReplicationScopePanel({ onError }: Props) {
  const { t } = useTranslation();
  const [projects, setProjects] = useState<ReplicationProjectEntry[] | null>(null);
  const [customers, setCustomers] = useState<ReplicationCustomerEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [p, c] = await Promise.all([api.replication.listProjects(), api.replication.listCustomers()]);
      setProjects(p);
      setCustomers(c);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void (async () => { await load(); })();
  }, [load]);

  const markPending = (key: string, on: boolean) => {
    setPending((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const setProjectDirection = async (id: string, direction: ReplicationDirection) => {
    const before = projects?.find((p) => p._id === id)?.direction ?? 'off';
    setProjects((prev) => prev?.map((p) => (p._id === id ? { ...p, direction } : p)) ?? null);
    markPending(`p:${id}`, true);
    try {
      await api.replication.setProjectDirection(id, direction);
    } catch (err) {
      setProjects((prev) => prev?.map((p) => (p._id === id ? { ...p, direction: before } : p)) ?? null);
      onError(errorMessage(err));
    } finally {
      markPending(`p:${id}`, false);
    }
  };

  const setCustomerDirection = async (id: string, direction: ReplicationDirection) => {
    const before = customers?.find((c) => c._id === id)?.direction ?? 'off';
    setCustomers((prev) => prev?.map((c) => (c._id === id ? { ...c, direction } : c)) ?? null);
    markPending(`c:${id}`, true);
    try {
      await api.replication.setCustomerDirection(id, direction);
    } catch (err) {
      setCustomers((prev) => prev?.map((c) => (c._id === id ? { ...c, direction: before } : c)) ?? null);
      onError(errorMessage(err));
    } finally {
      markPending(`c:${id}`, false);
    }
  };

  const groups = useMemo(() => {
    if (!projects || !customers) return null;
    const byId = new Map(projects.map((p) => [p._id, p]));
    const linked = new Set<string>();
    const needle = filter.trim().toLowerCase();
    const match = (name: string) => !needle || name.toLowerCase().includes(needle);
    const customerGroups = customers.flatMap((c) => {
      const members = c.projectIds
        .map((id) => byId.get(id))
        .filter((p): p is ReplicationProjectEntry => !!p);
      for (const m of members) linked.add(m._id);
      const shownMembers = match(c.name) ? members : members.filter((m) => match(m.name));
      if (!match(c.name) && shownMembers.length === 0) return [];
      return [{ customer: c, members: shownMembers }];
    });
    const unlinked = projects.filter((p) => !linked.has(p._id) && match(p.name));
    return { customerGroups, unlinked };
  }, [projects, customers, filter]);

  const projectRow = (p: ReplicationProjectEntry, indent: boolean, keyPrefix: string) => (
    <div
      key={`${keyPrefix}:${p._id}`}
      className={`flex items-center gap-3 py-1 pr-2 rounded-sm hover:bg-gray-800 ${indent ? 'pl-7' : 'pl-2'}`}
      data-testid="repl-project-row"
    >
      <span className="text-sm text-gray-200 flex-1 truncate">
        {indent && <span className="text-gray-600 mr-1" aria-hidden="true">└</span>}
        {p.name}
        {p.favorite && <span className="ml-1 text-xs text-amber-400">★</span>}
      </span>
      <ReplicationDirectionSwitch
        label={t('replication.directionFor', { name: p.name })}
        value={p.direction}
        disabled={pending.has(`p:${p._id}`)}
        onChange={(d) => { void setProjectDirection(p._id, d); }}
      />
    </div>
  );

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-4">
      <div className="flex items-center justify-between mb-1 gap-2">
        <h2 className="text-sm font-medium text-gray-300">{t('replication.scopeTitle')}</h2>
        <Button variant="ghost" size="xs" onClick={() => { void load(); }} disabled={loading} aria-label={t('replication.scopeReload')}>
          ⟳
        </Button>
      </div>
      <p className="text-xs text-gray-500 mb-2">{t('replication.scopeHint')}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-gray-500 mb-3">
        <span>↑ {t('replication.direction.pushHint')}</span>
        <span>↓ {t('replication.direction.pullHint')}</span>
        <span>↕ {t('replication.direction.bothHint')}</span>
      </div>
      <input
        type="search"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder={t('replication.scopeFilter')}
        className="w-full mb-3 bg-gray-800 border border-gray-600 text-gray-200 rounded-sm px-3 py-1.5 text-sm focus:outline-hidden focus:ring-1 focus:ring-violet-500"
      />
      {!groups ? (
        <p className="text-xs text-gray-600">{t('common.loading')}</p>
      ) : (
        <div className="space-y-4 max-h-[32rem] overflow-y-auto pr-1">
          <section>
            <h3 className="text-xs uppercase tracking-wide text-gray-500 mb-1">{t('replication.scopeCustomers')}</h3>
            {groups.customerGroups.length === 0 ? (
              <p className="text-xs text-gray-600 pl-2">{t('replication.scopeNoCustomers')}</p>
            ) : (
              <div className="space-y-2">
                {groups.customerGroups.map(({ customer: c, members }) => (
                  <div key={c._id} className="border border-gray-800 rounded-sm py-1" data-testid="repl-customer-group">
                    <div className="flex items-center gap-3 px-2 py-1">
                      <span className="text-sm font-medium text-gray-100 flex-1 truncate">
                        {c.name}
                        {c.status && c.status !== 'active' && (
                          <span className="ml-2 text-[10px] uppercase text-gray-500">{c.status}</span>
                        )}
                      </span>
                      <ReplicationDirectionSwitch
                        label={t('replication.directionFor', { name: c.name })}
                        value={c.direction}
                        disabled={pending.has(`c:${c._id}`)}
                        onChange={(d) => { void setCustomerDirection(c._id, d); }}
                      />
                    </div>
                    {members.length === 0 ? (
                      <p className="text-xs text-gray-600 pl-7 py-0.5">{t('replication.scopeNoLinkedProjects')}</p>
                    ) : (
                      members.map((p) => projectRow(p, true, c._id))
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
          <section>
            <h3 className="text-xs uppercase tracking-wide text-gray-500 mb-1">{t('replication.scopeUnlinkedProjects')}</h3>
            {groups.unlinked.length === 0 ? (
              <p className="text-xs text-gray-600 pl-2">{t('replication.projectSelectionEmpty')}</p>
            ) : (
              <div className="space-y-0.5">{groups.unlinked.map((p) => projectRow(p, false, 'none'))}</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
