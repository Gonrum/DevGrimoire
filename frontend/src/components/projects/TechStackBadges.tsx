import { useTranslation } from 'react-i18next';
import Badge from '../ui/Badge';

// Project cards show at most this many tech tags (T-565).
export const CARD_TECH_LIMIT = 6;

interface Props {
  techStack: string[];
  limit?: number;
  className?: string;
}

/**
 * Compact tech-stack row for project cards: the first `limit` tags plus a
 * non-interactive "+N more" hint whose tooltip lists the hidden tags. Long
 * tags stay on one line and are truncated (full name in the tooltip).
 */
export default function TechStackBadges({ techStack, limit = CARD_TECH_LIMIT, className = '' }: Props) {
  const { t } = useTranslation();
  if (techStack.length === 0) return null;
  const shown = techStack.slice(0, limit);
  const hidden = techStack.slice(limit);

  return (
    <div className={`flex flex-wrap items-center gap-1 ${className}`}>
      {shown.map((tech) => (
        <Badge key={tech} color="bg-gray-800 text-gray-300" className="inline-block max-w-40 truncate align-middle">
          <span title={tech}>{tech}</span>
        </Badge>
      ))}
      {hidden.length > 0 && (
        <span className="text-xs text-gray-500 px-1" title={hidden.join(', ')}>
          {t('projectDetail.overview.showAll', { count: hidden.length })}
        </span>
      )}
    </div>
  );
}
