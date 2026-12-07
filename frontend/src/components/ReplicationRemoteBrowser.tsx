import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api, RemoteCustomerEntry, RemoteProjectEntry, ReplicationDirection,
} from '../api/client';
import { errorMessage } from '../lib/narrow';
import Button from './ui/Button';
import ReplicationDirectionSwitch from './ReplicationDirectionSwitch';

interface Props {
  onError: (msg: string) => void;
  onSuccess: (msg: string) => void;
  /** Called after a change, so the local list can reload (a container may
   *  arrive here through the peer's re-send). */
  onChanged: () => void;
}

type Kind = 'project' | 'customer';
interface Row {
  kind: Kind;
  _id: string;
  name: string;
  remoteDirection: ReplicationDirection;
  existsLocally: boolean;
  localDirection: ReplicationDirection;
}

/** Mirror of a direction: what the peer sends, this side receives. */
const MIRROR: Record<ReplicationDirection, ReplicationDirection> = { off: 'off', push: 'pull', pull: 'push', both: 'both' };

/**
 * Projects and customers of the counterparty (M-41, T-370), with their
 * direction THERE and whether they exist here. Changing the switch sets the
 * direction on the peer from this instance; if the container also exists
 * here, the local direction is set to the mirror so both sides agree.
 */
export default function ReplicationRemoteBrowser({ onError, onSuccess, onChanged }: Props) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [projects, customers]: [RemoteProjectEntry[], RemoteCustomerEntry[]] = await Promise.all([
        api.replication.listRemoteProjects(),
        // An older peer has no customer list: show its projects anyway.
        api.replication.listRemoteCustomers().catch(() => []),
      ]);
      setRows([
        ...customers.map((c): Row => ({ kind: 'customer', ...c })),
        ...projects.map((p): Row => ({
          kind: 'project', _id: p._id, name: p.name, remoteDirection: p.remoteDirection,
          existsLocally: p.existsLocally, localDirection: p.localDirection,
        })),
      ]);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  const setRemote = async (row: Row, remoteDirection: ReplicationDirection) => {
    const key = `${row.kind}:${row._id}`;
    setPending((prev) => new Set(prev).add(key));
    try {
      const localDirection = MIRROR[remoteDirection];
      const res = await api.replication.setRemoteDirection(row.kind, row._id, remoteDirection, localDirection);
      setRows((prev) => prev?.map((r) => (r.kind === row.kind && r._id === row._id
        ? { ...r, remoteDirection, localDirection: r.existsLocally ? localDirection : r.localDirection }
        : r)) ?? null);
      onSuccess(res.message);
      onChanged();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const section = (kind: Kind, title: string) => {
    const list = rows?.filter((r) => r.kind === kind) ?? [];
    return (
      <section>
        <h3 className="text-xs uppercase tracking-wide text-gray-500 mb-1">{title}</h3>
        {list.length === 0 ? (
          <p className="text-xs text-gray-600 pl-2">{t('replication.remoteProjectsEmpty')}</p>
        ) : (
          <div className="space-y-0.5">
            {list.map((r) => (
              <div key={`${kind}:${r._id}`} className="flex items-center gap-3 px-2 py-1 rounded-sm hover:bg-gray-800" data-testid="repl-remote-row">
                <span className="text-sm text-gray-200 flex-1 truncate">{r.name}</span>
                <span
                  className={`text-[10px] uppercase tracking-wide rounded-sm px-1.5 py-0.5 border ${
                    r.existsLocally
                      ? 'text-emerald-400 bg-emerald-900/20 border-emerald-800/40'
                      : 'text-gray-400 bg-gray-800/60 border-gray-700'
                  }`}
                  title={t('replication.remoteLocalDirection')}
                >
                  {r.existsLocally
                    ? `${t('replication.remoteHere')}: ${t(`replication.direction.${r.localDirection}`)}`
                    : t('replication.remoteNotHere')}
                </span>
                <ReplicationDirectionSwitch
                  label={t('replication.remoteDirectionFor', { name: r.name })}
                  value={r.remoteDirection}
                  disabled={pending.has(`${kind}:${r._id}`)}
                  onChange={(d) => { void setRemote(r, d); }}
                />
              </div>
            ))}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-4">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-sm font-medium text-gray-300">{t('replication.remoteTitle')}</h2>
        <Button variant="ghost" size="xs" onClick={() => { void load(); }} disabled={loading}>
          {loading ? '…' : (rows ? '⟳' : t('replication.remoteProjectsLoad'))}
        </Button>
      </div>
      <p className="text-xs text-gray-500 mb-3">{t('replication.remoteHint')}</p>
      {rows === null ? (
        <p className="text-xs text-gray-600">—</p>
      ) : (
        <div className="space-y-4 max-h-[28rem] overflow-y-auto pr-1">
          {section('customer', t('replication.scopeCustomers'))}
          {section('project', t('replication.remoteProjectsSection'))}
        </div>
      )}
    </div>
  );
}
