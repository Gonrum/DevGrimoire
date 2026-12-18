import { useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { LucideIcon } from 'lucide-react';

export interface SubTabItem<K extends string> {
  key: K;
  label: string;
  /** Shown only when > 0. */
  count?: number;
  /** Native title tooltip. */
  description?: string;
  /** Dimmed, still clickable. */
  muted?: boolean;
  icon?: LucideIcon;
}

type SubTabsTone = 'cyan' | 'violet';

interface SubTabsProps<K extends string> {
  items: readonly SubTabItem<K>[];
  active: K;
  onSelect: (key: K) => void;
  ariaLabel: string;
  tone?: SubTabsTone;
  className?: string;
}

// Full literal class strings (Tailwind cannot see assembled names).
const TONE_CLASSES: Record<SubTabsTone, { active: string; inactive: string; mutedInactive: string }> = {
  cyan: {
    active: 'border-cyan-400 text-cyan-400 font-medium',
    inactive: 'border-transparent text-gray-400 hover:text-gray-200 hover:border-gray-600 focus-visible:text-gray-100',
    mutedInactive: 'border-transparent text-gray-600 hover:text-gray-200 hover:border-gray-600 focus-visible:text-gray-100',
  },
  violet: {
    active: 'border-violet-500 text-violet-300 font-medium',
    inactive: 'border-transparent text-gray-500 hover:text-gray-300 hover:border-gray-700 focus-visible:text-gray-100',
    mutedInactive: 'border-transparent text-gray-600 hover:text-gray-300 hover:border-gray-700 focus-visible:text-gray-100',
  },
};

const COUNT_CLASSES = {
  active: 'text-xs px-1.5 py-0.5 rounded-full bg-gray-800 text-cyan-400',
  inactive: 'text-xs px-1.5 py-0.5 rounded-full bg-gray-800/80 text-gray-500',
};

/** The single tab-strip style used for in-page tabs across the app. */
export default function SubTabs<K extends string>({
  items,
  active,
  onSelect,
  ariaLabel,
  tone = 'cyan',
  className = '',
}: SubTabsProps<K>) {
  const [refs] = useState(() => new Map<K, HTMLButtonElement>());
  const toneClasses = TONE_CLASSES[tone];
  const hasActive = items.some((item) => item.key === active);

  useEffect(() => {
    // Bring the active tab into view by scrolling the strip itself, never the
    // page. This also runs on mount: a deep link to a tab far right in a long
    // strip would otherwise start with the active tab off-screen on a phone.
    const el = refs.get(active);
    const strip = el?.closest<HTMLElement>('[role="tablist"]');
    if (!el || !strip) return;
    const left = el.getBoundingClientRect().left - strip.getBoundingClientRect().left;
    const margin = 16;
    if (left < 0) strip.scrollLeft += left - margin;
    else if (left + el.offsetWidth > strip.clientWidth) {
      strip.scrollLeft += left + el.offsetWidth - strip.clientWidth + margin;
    }
  }, [active, refs]);

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const last = items.length - 1;
    let target: number;
    switch (e.key) {
      case 'ArrowRight': target = index === last ? 0 : index + 1; break;
      case 'ArrowLeft': target = index === 0 ? last : index - 1; break;
      case 'Home': target = 0; break;
      case 'End': target = last; break;
      default: return;
    }
    e.preventDefault();
    const next = items[target];
    if (!next) return;
    onSelect(next.key);
    refs.get(next.key)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      // pb-px keeps the tabs' -mb-px underline inside the padding box: without it
      // the strip overflows by 1px and shows a vertical scrollbar.
      className={`flex gap-1 border-b border-gray-800 overflow-x-auto overflow-y-hidden pb-px ${className}`}
    >
      {items.map((item, index) => {
        const isActive = item.key === active;
        const stateClasses = isActive
          ? toneClasses.active
          : item.muted
            ? toneClasses.mutedInactive
            : toneClasses.inactive;
        const Icon = item.icon;
        return (
          <button
            key={item.key}
            ref={(el) => {
              if (el) refs.set(item.key, el);
              else refs.delete(item.key);
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive || (!hasActive && index === 0) ? 0 : -1}
            title={item.description}
            onClick={() => onSelect(item.key)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm whitespace-nowrap transition-colors border-b-2 -mb-px focus-visible:outline-hidden focus-visible:bg-gray-800/60 ${stateClasses}`}
          >
            {Icon && <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />}
            {item.label}
            {item.count !== undefined && item.count > 0 && (
              <span className={isActive ? COUNT_CLASSES.active : COUNT_CLASSES.inactive}>{item.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
