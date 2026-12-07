import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, KubeCluster, KubeListRow } from '../../api/client';
import { errorMessage } from '../../lib/narrow';
import { useToast } from '../Toast';
import Button from '../ui/Button';
import ConfirmButton from '../ui/ConfirmButton';

/** Upper bound of the apply body (KUBE_APPLY_YAML_MAX in the backend). */
const YAML_MAX = 262144;

interface Props {
  cluster: KubeCluster;
  kind: string;
  row: KubeListRow;
  /** After a successful apply: the drawer and the list reload. */
  onApplied: () => void;
}

/**
 * YAML editor for Server-Side Apply (K3, T-501). Prefilled with the live
 * object minus server-owned fields (`GET …/apply-yaml`), applied behind a
 * confirmation that names cluster, namespace and name. Field manager
 * `devgrimoire`, no force: a conflict with another manager is shown as an
 * error, never silently won. Only rendered for writable clusters.
 */
export function KubeApplyEditor({ cluster, kind, row, onApplied }: Props) {
  const { t } = useTranslation();
  const { showSuccess } = useToast();
  const [text, setText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const namespace = row.namespace ?? '';

  const requestId = useRef(0);
  const loadTemplate = useCallback(async () => {
    const mine = ++requestId.current;
    setLoadError(null);
    try {
      const r = await api.getKubeApplyYaml(cluster._id, kind, row.name, namespace);
      if (mine !== requestId.current) return;
      setText(r.yaml);
      setDirty(false);
    } catch (err) {
      if (mine !== requestId.current) return;
      setLoadError(errorMessage(err, t('kube.drawer.loadFailed')));
    }
  }, [cluster._id, kind, row.name, namespace, t]);

  useEffect(() => {
    void (async () => { await loadTemplate(); })();
  }, [loadTemplate]);

  const target = `${cluster.label} · ${namespace || '—'} · ${row.name}`;
  const tooLarge = text !== null && text.length > YAML_MAX;
  const empty = text === null || text.trim() === '';

  const apply = async () => {
    if (text === null) return;
    setBusy(true);
    setApplyError(null);
    try {
      const results = await api.applyKubeYaml(cluster._id, { yaml: text, namespace });
      showSuccess(t('kube.apply.ok', { target, count: results.length }));
      onApplied();
      await loadTemplate();
    } catch (err) {
      // Shown inline (not only as a toast): a conflict message names the
      // other field manager and the field — the user needs it while editing.
      setApplyError(errorMessage(err, t('kube.actions.failed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2" data-testid="kube-apply-editor">
      <p className="text-xs text-slate-400">{t('kube.apply.hint')}</p>
      {loadError && <p className="text-sm text-red-300">{loadError}</p>}
      {text === null && !loadError ? (
        <p className="text-sm text-slate-400">{t('kube.view.loading')}</p>
      ) : (
        <textarea
          value={text ?? ''}
          onChange={(e) => { setText(e.target.value); setDirty(true); setApplyError(null); }}
          spellCheck={false}
          aria-label={t('kube.apply.editorLabel', { target })}
          className="h-80 w-full rounded-sm border border-slate-700 bg-slate-950 p-2 font-mono text-xs text-slate-200 focus:outline-hidden focus:ring-1 focus:ring-violet-500"
        />
      )}
      {applyError && (
        <p className="whitespace-pre-wrap rounded-sm border border-red-900/60 bg-red-950/40 p-2 text-xs text-red-300" role="alert">
          {applyError}
        </p>
      )}
      {tooLarge && <p className="text-xs text-amber-300">{t('kube.apply.tooLarge')}</p>}
      <div className="flex items-center gap-2">
        <ConfirmButton
          variant="danger" confirmVariant="danger-solid" size="xs"
          disabled={busy || empty || tooLarge}
          label={t('kube.apply.apply')}
          confirmLabel={t('kube.apply.confirm', { target })}
          timeout={5000}
          onConfirm={apply}
        />
        <Button
          type="button" variant="ghost" size="xs" disabled={busy}
          onClick={() => { void loadTemplate(); setApplyError(null); }}
        >
          {t('kube.apply.reload')}
        </Button>
        {dirty && <span className="text-xs text-amber-300">{t('kube.apply.unsaved')}</span>}
      </div>
    </div>
  );
}
