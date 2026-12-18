import { useTranslation } from 'react-i18next';
import SubTabs, { type SubTabItem } from '../ui/SubTabs';
import { areaTabs, type AreaKey } from '../../lib/project-areas';
import { AREA_LABEL_KEY, TAB_DESC_KEY } from './areas';
import { TAB_ICON, isTab, type Tab } from './tabs';

interface Props {
  area: AreaKey;
  activeTab: Tab;
  availableTabs: readonly Tab[];
  tabLabels: Record<Tab, string>;
  /** `undefined` = no counter (or not loaded yet); a known 0 dims the sub-tab. */
  tabCounts: Partial<Record<Tab, number>>;
  onSelect: (tab: Tab) => void;
}

/** Heading + sub-tab strip of a group area; replaces the tab's own title row. */
export default function ProjectAreaHeader({ area, activeTab, availableTabs, tabLabels, tabCounts, onSelect }: Props) {
  const { t } = useTranslation();
  const label = t(AREA_LABEL_KEY[area]);
  const items: SubTabItem<Tab>[] = areaTabs(area, availableTabs).filter(isTab).map((tab) => {
    const descKey = TAB_DESC_KEY[tab];
    const count = tabCounts[tab];
    return {
      key: tab,
      label: tabLabels[tab],
      count,
      description: descKey ? t(descKey) : undefined,
      muted: count === 0,
      icon: TAB_ICON[tab],
    };
  });

  return (
    <div className="space-y-2">
      <h2 className="text-lg font-semibold text-gray-100">{label}</h2>
      <SubTabs items={items} active={activeTab} onSelect={onSelect} ariaLabel={label} />
    </div>
  );
}
