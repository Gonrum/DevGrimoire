import { useTranslation } from 'react-i18next';
import { REPLICATION_DIRECTIONS, ReplicationDirection } from '../api/client';

/** Four-way segmented switch for a container's replication direction (M-41). */
const SYMBOL: Record<ReplicationDirection, string> = { off: '–', push: '↑', pull: '↓', both: '↕' };

// Full class strings per direction: Tailwind only ships classes it can see.
const ACTIVE_CLASS: Record<ReplicationDirection, string> = {
  off: 'bg-gray-700 text-gray-100',
  push: 'bg-sky-700 text-white',
  pull: 'bg-amber-700 text-white',
  both: 'bg-emerald-700 text-white',
};

interface Props {
  value: ReplicationDirection;
  onChange: (next: ReplicationDirection) => void;
  disabled?: boolean;
  /** Accessible group name, e.g. the project name. */
  label: string;
}

export default function ReplicationDirectionSwitch({ value, onChange, disabled, label }: Props) {
  const { t } = useTranslation();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex shrink-0 rounded-sm border border-gray-700 overflow-hidden text-xs"
    >
      {REPLICATION_DIRECTIONS.map((dir) => {
        const active = dir === value;
        const text = t(`replication.direction.${dir}`);
        return (
          <button
            key={dir}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            title={t(`replication.direction.${dir}Hint`)}
            onClick={() => { if (!active) onChange(dir); }}
            className={`px-2 py-0.5 border-l border-gray-700 first:border-l-0 disabled:opacity-40 disabled:cursor-not-allowed ${
              active ? ACTIVE_CLASS[dir] : 'bg-gray-900 text-gray-400 hover:bg-gray-800 hover:text-gray-200'
            }`}
          >
            <span aria-hidden="true" className="mr-1">{SYMBOL[dir]}</span>
            {text}
          </button>
        );
      })}
    </div>
  );
}
