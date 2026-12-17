import { useState, useMemo, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Knowledge, api } from '../api/client';
import { errorMessage, optionOr } from '../lib/narrow';
import Markdown from './Markdown';
import MarkdownEditor from './MarkdownEditor';
import { useToast } from './Toast';
import Card from './ui/Card';
import EmptyState from './ui/EmptyState';
import Badge from './ui/Badge';
import Button from './ui/Button';
import ConfirmButton from './ui/ConfirmButton';
import { FormInput, FormSelect } from './ui/FormField';
import FilterPill from './ui/FilterPill';
import TabToolbar from './ui/TabToolbar';
import { markdownToPlainText } from '../lib/plain-text';

/** Laufzeit-Whitelist des Scope-`<select>` — vorher ein blanker Cast. */
const KNOWLEDGE_SCOPES = ['project', 'customer', 'global'] as const;

interface KnowledgeFormData {
  topic: string;
  scope: (typeof KNOWLEDGE_SCOPES)[number];
  category: string;
  tags: string;
  content: string;
}

const emptyForm = (defaultScope: KnowledgeFormData['scope']): KnowledgeFormData => ({
  topic: '',
  scope: defaultScope,
  category: '',
  tags: '',
  content: '',
});

function fromKnowledge(entry: Knowledge): KnowledgeFormData {
  return {
    topic: entry.topic,
    scope: entry.scope === 'global' ? 'global' : entry.scope === 'customer' ? 'customer' : 'project',
    category: entry.category || '',
    tags: entry.tags.join(', '),
    content: entry.content,
  };
}

function KnowledgeForm({
  initial,
  editId,
  projectId,
  customerId,
  categories,
  onDone,
  onCancel,
}: {
  initial: KnowledgeFormData;
  editId?: string;
  projectId?: string;
  customerId?: string;
  categories: string[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { showSuccess, showError } = useToast();
  const [form, setForm] = useState<KnowledgeFormData>(initial);
  const [saving, setSaving] = useState(false);

  const update = (patch: Partial<KnowledgeFormData>) => setForm((current) => ({ ...current, ...patch }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.topic.trim() || !form.content.trim()) return;

    setSaving(true);
    try {
      const payload = {
        topic: form.topic.trim(),
        content: form.content,
        category: form.category.trim() || undefined,
        tags: form.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
      };

      if (editId) {
        await api.knowledge.update(editId, payload);
        showSuccess(t('knowledge.updated', { topic: payload.topic }));
      } else {
        await api.knowledge.create({
          ...payload,
          scope: form.scope,
          projectId: form.scope === 'project' ? projectId : undefined,
          customerId: form.scope === 'customer' ? customerId : undefined,
        });
        showSuccess(t('knowledge.created', { topic: payload.topic }));
      }
      onDone();
    } catch (err) {
      showError(errorMessage(err, t('common.errorSaving')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <form onSubmit={(e) => { void handleSubmit(e); }} className="space-y-4">
        <h3 className="text-sm font-semibold">
          {editId ? t('knowledge.editEntry') : t('knowledge.newEntry')}
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <FormInput
            label={t('knowledge.topic')}
            required
            value={form.topic}
            onChange={(e) => update({ topic: e.target.value })}
            placeholder={t('knowledge.topicPlaceholder')}
            autoFocus
          />
          <FormInput
            label={t('common.category')}
            value={form.category}
            onChange={(e) => update({ category: e.target.value })}
            placeholder={t('knowledge.categoryPlaceholder')}
            list="knowledge-categories"
          />
          <datalist id="knowledge-categories">
            {categories.map((category) => <option key={category} value={category} />)}
          </datalist>
        </div>
        <FormSelect
          label={t('knowledge.scope')}
          value={form.scope}
          disabled={!!editId}
          onChange={(e) => update({ scope: optionOr(e.target.value, KNOWLEDGE_SCOPES, form.scope) })}
        >
          {projectId && <option value="project">{t('knowledge.scopeProject')}</option>}
          {customerId && <option value="customer">{t('knowledge.scopeCustomer')}</option>}
          <option value="global">{t('knowledge.scopeGlobal')}</option>
        </FormSelect>
        <FormInput
          label={t('common.tags')}
          value={form.tags}
          onChange={(e) => update({ tags: e.target.value })}
          placeholder={t('common.commaSeparated')}
        />
        <div>
          <label className="block text-xs text-gray-500 mb-1">
            {t('knowledge.content')} *
          </label>
          <MarkdownEditor
            value={form.content}
            onChange={(content) => update({ content })}
            rows={12}
            placeholder={t('knowledge.contentPlaceholder')}
          />
        </div>
        <div className="flex gap-2 pt-2">
          <Button type="submit" variant="primary" size="md" disabled={saving || !form.topic.trim() || !form.content.trim()}>
            {saving ? t('common.saving') : editId ? t('common.update') : t('common.create')}
          </Button>
          <Button type="button" variant="secondary" size="md" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

const EXCERPT_MAX = 200;

/** One-line plain-text preview of markdown content for the collapsed row. */
function markdownExcerpt(markdown: string): string {
  const text = markdownToPlainText(markdown).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX).trimEnd()}…` : text;
}

export default function KnowledgeList({
  entries,
  projectId,
  customerId,
  onUpdate,
}: {
  entries: Knowledge[];
  /** Project context — set this OR customerId. */
  projectId?: string;
  customerId?: string;
  onUpdate: () => void;
}) {
  const defaultScope: KnowledgeFormData['scope'] = customerId ? 'customer' : 'project';
  const { t, i18n } = useTranslation();
  const { showSuccess, showError } = useToast();
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingEntry, setEditingEntry] = useState<Knowledge | null>(null);
  const [searchParams] = useSearchParams();
  const targetId = searchParams.get('id');
  const [handledId, setHandledId] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Open an entry linked via ?id=: clear the category filter, expand and highlight it.
  // Adjusted during render (not in an effect); runs once per id, as soon as the
  // entry is present (entries may load late).
  if (targetId && handledId !== targetId && entries.some((e) => e._id === targetId)) {
    setHandledId(targetId);
    setSelectedCategory(null);
    setHighlightId(targetId);
    setExpandedId(targetId);
  }

  // Scroll after the card has rendered; drop the highlight after 3 s.
  useEffect(() => {
    if (!highlightId || showForm) return;
    document.getElementById(`knowledge-${highlightId}`)?.scrollIntoView({ block: 'start' });
    const timer = setTimeout(() => setHighlightId(null), 3000);
    return () => clearTimeout(timer);
  }, [highlightId, showForm]);

  const categories = useMemo(() => {
    const cats = new Set<string>();
    entries.forEach((e) => { if (e.category) cats.add(e.category); });
    return Array.from(cats).sort();
  }, [entries]);

  const filtered = selectedCategory
    ? entries.filter((e) => e.category === selectedCategory)
    : entries;

  const visibleEntries = selectedCategory === '__none__'
    ? entries.filter((e) => !e.category)
    : filtered;

  const handleFormDone = () => {
    setShowForm(false);
    setEditingEntry(null);
    onUpdate();
  };

  const handleDelete = async (entry: Knowledge) => {
    try {
      await api.knowledge.delete(entry._id);
      showSuccess(t('knowledge.deleted', { topic: entry.topic }));
      onUpdate();
    } catch (err) {
      showError(errorMessage(err, t('common.errorDeleting')));
    }
  };

  if (showForm) {
    return (
      <KnowledgeForm
        initial={editingEntry ? fromKnowledge(editingEntry) : emptyForm(defaultScope)}
        editId={editingEntry?._id}
        projectId={projectId}
        customerId={customerId}
        categories={categories}
        onDone={handleFormDone}
        onCancel={() => { setShowForm(false); setEditingEntry(null); }}
      />
    );
  }

  return (
    <div>
      <TabToolbar
        className="mb-4"
        primaryAction={(
          <Button type="button" variant="primary" size="sm" onClick={() => { setEditingEntry(null); setShowForm(true); }}>
            {t('knowledge.newEntry')}
          </Button>
        )}
        filters={entries.length > 0 ? (
          <>
            <FilterPill active={selectedCategory === null} count={entries.length} onClick={() => setSelectedCategory(null)}>
              {t('common.all')}
            </FilterPill>
            {categories.map((cat) => (
              <FilterPill key={cat} active={selectedCategory === cat} count={entries.filter((e) => e.category === cat).length} onClick={() => setSelectedCategory(selectedCategory === cat ? null : cat)}>
                {cat}
              </FilterPill>
            ))}
            {entries.some((e) => !e.category) && (
              <FilterPill active={selectedCategory === '__none__'} count={entries.filter((e) => !e.category).length} onClick={() => setSelectedCategory('__none__')}>
                {t('knowledge.noCategory')}
              </FilterPill>
            )}
          </>
        ) : undefined}
      />
      {entries.length === 0 ? (
        <EmptyState message={t('knowledge.noKnowledge')} />
      ) : visibleEntries.length === 0 ? (
        <EmptyState message={t('knowledge.noFiltered')} />
      ) : (
        <Card padding="none" className="divide-y divide-gray-800 overflow-hidden">
          {visibleEntries.map((e) => {
            const expanded = e._id === expandedId;
            const excerpt = expanded ? '' : markdownExcerpt(e.content);
            return (
              <div
                key={e._id}
                id={`knowledge-${e._id}`}
                className={e._id === highlightId ? 'ring-2 ring-inset ring-indigo-400' : undefined}
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedId(expanded ? null : e._id)}
                  className="w-full text-left px-4 py-2.5 hover:bg-gray-800/40 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`text-gray-500 text-xs shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden>
                        ▸
                      </span>
                      <span className="text-sm font-semibold truncate">{e.topic}</span>
                      {e.category && (
                        <Badge color="bg-indigo-900/40 text-indigo-300">
                          {e.category}
                        </Badge>
                      )}
                      {e.scope === 'global' && (
                        <Badge color="bg-cyan-900/40 text-cyan-300">
                          {t('knowledge.scopeGlobalShort')}
                        </Badge>
                      )}
                      {e.scope === 'customer' && (
                        <Badge color="bg-amber-900/40 text-amber-300">
                          {t('knowledge.scopeCustomerShort')}
                        </Badge>
                      )}
                    </div>
                    <span className="text-xs text-gray-600 shrink-0">
                      {new Date(e.updatedAt).toLocaleDateString(i18n.language === 'de' ? 'de-DE' : 'en-US')}
                    </span>
                  </div>
                  {excerpt && (
                    <p className="text-xs text-gray-500 truncate mt-0.5 pl-5">{excerpt}</p>
                  )}
                </button>
                {expanded && (
                  <div className="px-4 pb-4 pl-9">
                    <Markdown className="text-gray-400">{e.content}</Markdown>
                    {e.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-3">
                        {e.tags.map((tag) => (
                          <Badge key={tag} color="bg-purple-900/40 text-purple-300">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    )}
                    <div className="flex gap-2 mt-4 pt-3 border-t border-gray-800">
                      <Button
                        size="xs"
                        onClick={() => {
                          setEditingEntry(e);
                          setShowForm(true);
                        }}
                      >
                        {t('common.edit')}
                      </Button>
                      <ConfirmButton
                        onConfirm={() => handleDelete(e)}
                        label={t('common.delete')}
                        confirmLabel={t('common.confirmDeleteLong')}
                        size="xs"
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}
