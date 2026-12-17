import { useTranslation } from 'react-i18next';
import { Activity } from '../api/client';
import { ENTITY_ICONS, ACTION_COLORS } from '../constants/colors';
import EmptyState from './ui/EmptyState';
import i18n from '../i18n';
import { groupActivityFeed } from '../lib/activity-feed';

function formatTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);

  if (diffMin < 1) return i18n.t('activity.justNow');
  if (diffMin < 60) return i18n.t('activity.minutesAgo', { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return i18n.t('activity.hoursAgo', { count: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return i18n.t('activity.daysAgo', { count: diffDays });
  const dateLocale = i18n.language === 'de' ? 'de-DE' : 'en-US';
  return date.toLocaleDateString(dateLocale, { day: '2-digit', month: '2-digit', year: '2-digit' });
}

interface Props {
  activities: Activity[];
  /** Max rows to render after filtering and grouping. */
  limit?: number;
}

export default function ActivityList({ activities, limit }: Props) {
  const { t } = useTranslation();
  const groups = groupActivityFeed(activities);
  const shown = limit === undefined ? groups : groups.slice(0, limit);

  if (shown.length === 0) {
    return <EmptyState message={t('activity.noActivities')} />;
  }

  return (
    <div className="space-y-1">
      {shown.map(({ activity: a, count }) => (
        <div key={a._id} className="flex items-start gap-3 py-2 border-b border-gray-800/50">
          <span className="text-sm mt-0.5 shrink-0" title={a.entity}>
            {ENTITY_ICONS[a.entity] || '\u25CF'}
          </span>
          <div className="flex-1 min-w-0">
            <p className="text-sm text-gray-300">
              {a.summary || `${a.entity} ${a.action}`}
              {count > 1 && (
                <span className="ml-1.5 text-xs text-gray-500" title={t('activity.repeated', { count })}>
                  ×{count}
                </span>
              )}
            </p>
            <div className="flex items-center gap-2 mt-0.5">
              <span className={`text-xs ${ACTION_COLORS[a.action] || 'text-gray-500'}`}>
                {a.action}
              </span>
              {a.username && (
                <span className="text-xs text-gray-500">{a.username}</span>
              )}
              <span className="text-xs text-gray-600">
                {formatTime(a.createdAt)}
              </span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
