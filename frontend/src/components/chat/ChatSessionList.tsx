import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Trash2, X } from 'lucide-react';
import { useToast } from '../Toast';
import { LoadingText } from '../ui/LoadingSpinner';
import { errorMessage } from '../../lib/narrow';

export interface ChatSessionListItem {
  _id: string;
  title?: string;
  updatedAt?: string;
}

export interface ChatSessionListLabels {
  loading: string;
  empty: string;
  untitled: string;
  delete: string;
  deleteConfirm: string;
  cancel: string;
}

/**
 * Stored chat sessions: open one, or delete it after a second click.
 * Presentational — the caller loads the list (`null` = loading) and drops a
 * deleted entry from it once `onDelete` resolved.
 */
export function ChatSessionList<T extends ChatSessionListItem>({
  sessions,
  activeId,
  onOpen,
  onDelete,
  busy = false,
  renderSubtitle,
  labels,
}: {
  sessions: T[] | null;
  activeId: string | undefined;
  onOpen: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
  /** Disables open and delete (e.g. while a turn is running). */
  busy?: boolean;
  /** Extra line under the date (e.g. the place of the last question). */
  renderSubtitle?: (session: T) => ReactNode;
  labels: ChatSessionListLabels;
}) {
  const { i18n } = useTranslation();
  const { showError } = useToast();
  const [armed, setArmed] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const remove = (id: string): void => {
    if (deleting) return;
    setDeleting(id);
    onDelete(id).then(
      () => {
        setDeleting(null);
        setArmed(null);
      },
      (err: unknown) => {
        setDeleting(null);
        showError(errorMessage(err));
      },
    );
  };

  const formatDate = (iso: string | undefined): string =>
    iso ? new Date(iso).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' }) : '';

  return (
    <div className="max-h-64 overflow-y-auto border-b border-gray-700 bg-gray-900/60 text-xs">
      {sessions === null && <div className="px-2 py-1.5"><LoadingText text={labels.loading} /></div>}
      {sessions?.length === 0 && <p className="px-2 py-1.5 text-gray-500">{labels.empty}</p>}
      <ul>
        {sessions?.map((s) => {
          const active = s._id === activeId;
          const subtitle = renderSubtitle?.(s);
          return (
            <li key={s._id} className={`group flex items-center gap-1 px-2 py-1 ${active ? 'bg-gray-700/60' : 'hover:bg-gray-800'}`}>
              <button
                type="button"
                className="min-w-0 flex-1 text-left disabled:opacity-50"
                aria-current={active ? 'true' : undefined}
                disabled={busy}
                onClick={() => onOpen(s._id)}
              >
                <span className={`block truncate ${active ? 'text-gray-100' : 'text-gray-300'}`}>{s.title || labels.untitled}</span>
                <span className="block text-[10px] text-gray-500">{formatDate(s.updatedAt)}</span>
                {subtitle ? <span className="block truncate text-[10px] text-gray-500">{subtitle}</span> : null}
              </button>
              {armed === s._id ? (
                <>
                  <button
                    type="button"
                    disabled={deleting !== null || busy}
                    className="rounded-sm bg-red-700 px-1.5 py-0.5 text-[10px] text-white hover:bg-red-600 disabled:opacity-50"
                    onClick={() => remove(s._id)}
                  >
                    {deleting === s._id ? <Loader2 size={10} className="animate-spin" /> : labels.deleteConfirm}
                  </button>
                  <button
                    type="button"
                    aria-label={labels.cancel}
                    className="rounded-sm p-0.5 text-gray-400 hover:text-gray-200"
                    onClick={() => setArmed(null)}
                  >
                    <X size={12} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  title={labels.delete}
                  aria-label={labels.delete}
                  disabled={busy}
                  className="rounded-sm p-0.5 text-gray-500 opacity-0 hover:text-red-400 focus:opacity-100 group-hover:opacity-100"
                  onClick={() => setArmed(s._id)}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
