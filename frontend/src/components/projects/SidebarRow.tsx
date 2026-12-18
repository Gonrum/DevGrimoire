import type { LucideIcon } from 'lucide-react';
import { showCount } from '../../lib/project-detail-view';

interface SidebarRowProps {
  icon: LucideIcon;
  label: string;
  active: boolean;
  /** Icon-only rail: label moves into the tooltip, a counter becomes a dot. */
  collapsed: boolean;
  /** Counter pill, shown only when > 0. */
  count?: number;
  /** Right-aligned secondary text (e.g. the area of a search hit); replaces the counter. */
  hint?: string;
  /** Sets `aria-current="page"` on the active row (opt-in, so existing sidebars keep their markup). */
  markCurrent?: boolean;
  onClick: () => void;
}

/** One entry of a detail-page sidebar (project areas, customer tabs, Arkanum). */
export default function SidebarRow({ icon: Icon, label, active, collapsed, count, hint, markCurrent = false, onClick }: SidebarRowProps) {
  const hasCount = showCount(count);
  return (
    <button
      type="button"
      onClick={onClick}
      title={collapsed ? label : undefined}
      aria-current={markCurrent && active ? 'page' : undefined}
      className={`w-full text-left rounded-lg flex items-center transition-colors ${
        collapsed ? 'justify-center px-0 py-2 relative' : 'justify-between px-3 py-1.5'
      } text-sm ${
        active ? 'bg-gray-800 text-cyan-400 font-medium' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'
      }`}
    >
      {collapsed ? (
        <>
          <Icon className="w-5 h-5" />
          {hasCount && <span className="absolute top-1 right-2 w-1.5 h-1.5 rounded-full bg-cyan-500" />}
        </>
      ) : (
        <>
          <span className="flex items-center gap-2 min-w-0">
            <Icon className="w-4 h-4 shrink-0" />
            <span className="truncate">{label}</span>
          </span>
          {hint !== undefined ? (
            <span className="text-xs text-gray-600 shrink-0 ml-2">{hint}</span>
          ) : hasCount && (
            <span className={`text-xs px-1.5 py-0.5 rounded-full shrink-0 ml-2 ${
              active ? 'bg-gray-700 text-cyan-400' : 'bg-gray-800/80 text-gray-500'
            }`}>
              {count}
            </span>
          )}
        </>
      )}
    </button>
  );
}
