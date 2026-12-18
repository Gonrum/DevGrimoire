import { useEffect, useRef } from 'react';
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
    inactive: 'border-transparent text-gray-400 hover:text-gray-200 hover:border-gray-600',
    mutedInactive: 'border-transparent text-gray-600 hover:text-gray-200 hover:border-gray-600',
  },
  violet: {
    active: 'border-violet-500 text-violet-300 font-medium',
    inactive: 'border-transparent text-gray-500 hover:text-gray-300 hover:border-gray-700',
    mutedInactive: 'border-transparent text-gray-600 hover:text-gray-300 hover:border-gray-700',
  },
};

const COUNT_CLASSES = {
  active: 'text-xs px-1.5 py-0.5 rounded-full ml-1.5 bg-gray-800 text-cyan-400',
  inactive: 'text-xs px-1.5 py-0.5 rounded-full ml-1.5 bg-gray-800/80 text-gray-500',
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
  const refs = useRef(new Map<K, HTMLButtonElement>());
  const toneClasses = TONE_CLASSES[tone];

  useEffect(() => {
    refs.current.get(active)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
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
    refs.current.get(next.key)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex gap-1 border-b border-gray-800 overflow-x-auto ${className}`}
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
              if (el) refs.current.set(item.key, el);
              else refs.current.delete(item.key);
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            title={item.description}
            onClick={() => onSelect(item.key)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm whitespace-nowrap transition-colors border-b-2 -mb-px ${stateClasses}`}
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
