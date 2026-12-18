import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelLeftClose, PanelLeftOpen, Search } from 'lucide-react';
import {
  PROJECT_AREAS, areaOfTab, resolveAreaTarget, searchTabs, type AreaKey,
} from '../../lib/project-areas';
import { AREA_ICON, AREA_LABEL_KEY, readRememberedTab } from './areas';
import { TAB_ICON, isTab, type Tab } from './tabs';
import SidebarRow from './SidebarRow';

const LS_COLLAPSED = 'dg.projectSidebar.collapsed';

function readCollapsed(): boolean {
  try { return localStorage.getItem(LS_COLLAPSED) === '1'; } catch { return false; }
}

function writeCollapsed(value: boolean): void {
  try { localStorage.setItem(LS_COLLAPSED, value ? '1' : '0'); } catch { /* storage unavailable */ }
}

interface Props {
  activeTab: Tab;
  availableTabs: readonly Tab[];
  tabLabels: Record<Tab, string>;
  /** Counters for single areas only (todos, milestones, oracle); shown when > 0. */
  areaCounts: Partial<Record<AreaKey, number>>;
  onSelect: (tab: Tab) => void;
  variant?: 'desktop' | 'drawer';
}

/** Project detail sidebar: nine fixed areas plus a search over areas and their sub-tabs. */
export default function ProjectAreaNav({
  activeTab, availableTabs, tabLabels, areaCounts, onSelect, variant = 'desktop',
}: Props) {
  const { t } = useTranslation();
  // The drawer (mobile) is always expanded; collapsing is desktop-only.
  const [collapsed, setCollapsed] = useState(() => variant === 'desktop' && readCollapsed());
  const [query, setQuery] = useState('');

  const activeArea = areaOfTab(activeTab);
  const q = query.trim().toLowerCase();
  const searching = q.length > 0 && !collapsed;

  const areas = PROJECT_AREAS.filter(
    (area) => !searching || t(AREA_LABEL_KEY[area.key]).toLowerCase().includes(q),
  );
  const hits = searching
    ? searchTabs(query, tabLabels, availableTabs).flatMap((hit) => (isTab(hit.tab) ? [{ tab: hit.tab, area: hit.area }] : []))
    : [];

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsed(next);
    // The rail has no search box, so a hidden query must not linger.
    if (next) setQuery('');
  };

  const selectArea = (area: AreaKey) => {
    const target = resolveAreaTarget(area, readRememberedTab(area), availableTabs);
    onSelect(isTab(target) ? target : 'overview');
    setQuery('');
  };

  const selectHit = (tab: Tab) => {
    onSelect(tab);
    setQuery('');
  };

  const searchLabel = t('sidebar.searchAreas');
  const searchBox = !collapsed && (
    <div className="relative flex-1 min-w-0">
      <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-600" aria-hidden="true" />
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
        placeholder={searchLabel}
        aria-label={searchLabel}
        className="w-full bg-gray-800/60 text-sm text-gray-200 placeholder-gray-600 rounded-lg pl-7 pr-2 py-1.5 focus:outline-hidden focus:ring-1 focus:ring-cyan-500"
      />
    </div>
  );

  return (
    <nav aria-label={t('sidebar.areas')} className={`${collapsed ? 'w-14' : 'w-56'} shrink-0 transition-[width] duration-150`}>
      <div className={`flex ${collapsed ? 'justify-center' : 'justify-between'} items-center gap-2 mb-3 px-1`}>
        {searchBox}
        {variant === 'desktop' && (
          <button
            type="button"
            onClick={toggleCollapsed}
            title={collapsed ? t('sidebar.expand') : t('sidebar.collapse')}
            aria-label={collapsed ? t('sidebar.expand') : t('sidebar.collapse')}
            className="text-gray-500 hover:text-gray-300 p-1 shrink-0"
          >
            {collapsed ? <PanelLeftOpen className="w-5 h-5" /> : <PanelLeftClose className="w-5 h-5" />}
          </button>
        )}
      </div>

      <div className="space-y-3">
        {areas.length > 0 && (
          <ul className="space-y-0.5">
            {areas.map((area) => (
              <li key={area.key}>
                <SidebarRow
                  icon={AREA_ICON[area.key]}
                  label={t(AREA_LABEL_KEY[area.key])}
                  active={activeArea === area.key}
                  collapsed={collapsed}
                  count={areaCounts[area.key]}
                  markCurrent
                  onClick={() => selectArea(area.key)}
                />
              </li>
            ))}
          </ul>
        )}

        {hits.length > 0 && (
          <ul className={`space-y-0.5 ${areas.length > 0 ? 'border-t border-gray-800 pt-3' : ''}`}>
            {hits.map((hit) => (
              <li key={hit.tab}>
                <SidebarRow
                  icon={TAB_ICON[hit.tab]}
                  label={tabLabels[hit.tab]}
                  hint={t(AREA_LABEL_KEY[hit.area])}
                  active={hit.tab === activeTab}
                  collapsed={false}
                  onClick={() => selectHit(hit.tab)}
                />
              </li>
            ))}
          </ul>
        )}

        {searching && areas.length === 0 && hits.length === 0 && (
          <p className="px-3 text-sm text-gray-600">{t('common.noResults', { query: query.trim() })}</p>
        )}
      </div>
    </nav>
  );
}
