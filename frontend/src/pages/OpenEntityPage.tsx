import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client';
import { LoadingText } from '../components/ui/LoadingSpinner';
import { isLinkable, parseOpenLink, resolveOpenTarget, type LinkableEntity } from '../lib/entity-links';

type Loaded = { _id: string; projectId?: string | null; customerId?: string | null };

const LOADERS: Record<LinkableEntity, (id: string) => Promise<Loaded>> = {
  todo: (id) => api.todos.get(id),
  knowledge: (id) => api.knowledge.get(id),
  manual: (id) => api.manuals.get(id),
  changelog: (id) => api.changelog.get(id),
  snippet: (id) => api.snippets.get(id),
  research: (id) => api.research.get(id),
};

/** Resolves `/open/:entity/:id` (links in chat answers) to the entry's real page. */
export default function OpenEntityPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { entity = '', id = '' } = useParams();
  const link = parseOpenLink(`/open/${entity}/${id}`);
  // Keyed by the link, so a stale failure never shows for a new link.
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const key = link ? `${link.entity}/${link.id}` : null;
  const failed = !link || failedKey === key;

  useEffect(() => {
    if (!key) return;
    const [kind, recordId] = key.split('/');
    if (!isLinkable(kind)) return;
    let cancelled = false;
    LOADERS[kind](recordId)
      .then((record) => {
        if (cancelled) return;
        const route = resolveOpenTarget(kind, record);
        if (route) void navigate(route, { replace: true });
        else setFailedKey(key);
      })
      .catch(() => {
        if (!cancelled) setFailedKey(key);
      });
    return () => {
      cancelled = true;
    };
  }, [key, navigate]);

  if (failed) {
    return (
      <div className="p-6 space-y-3">
        <p>{t('chat.openNotFound')}</p>
        <Link to="/" className="text-accent underline">{t('chat.openBack')}</Link>
      </div>
    );
  }
  return <LoadingText text={t('chat.openLoading')} />;
}
