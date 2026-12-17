/**
 * Noise reduction for activity feeds (T-567). Import-free and pure so it can
 * be shared by every feed (dashboard, project overview, project activity tab).
 */

/** Structural subset of `Activity` the helper needs. */
export interface FeedActivity {
  _id: string;
  projectId?: string;
  customerId?: string;
  entity: string;
  action: string;
  entityId?: string;
  summary?: string;
}

export interface ActivityGroup<T extends FeedActivity> {
  /** Newest entry of the run; rendered as the row. */
  activity: T;
  /** Number of directly consecutive identical entries (>= 1). */
  count: number;
}

// The knowledge graph refresh only carries its counts in the summary
// ("Wissensgraph aktualisiert: 12 Kanten, 0 neu, 0 entfernt"). The entity
// type narrows the match; the text check accepts the German wording and a
// possible English one.
const KG_NOOP_SUMMARY = /\b0\s+(?:neu|new)\s*,\s*0\s+(?:entfernt|removed)\b/i;

/** True for knowledge-graph refreshes that neither added nor removed an edge. */
export function isNoopKnowledgeGraphRefresh(a: FeedActivity): boolean {
  return a.entity === 'knowledge-graph' && KG_NOOP_SUMMARY.test(a.summary ?? '');
}

function sameEntry(a: FeedActivity, b: FeedActivity): boolean {
  return a.entity === b.entity
    && a.action === b.action
    && (a.entityId ?? '') === (b.entityId ?? '')
    && (a.summary ?? '') === (b.summary ?? '')
    && (a.projectId ?? '') === (b.projectId ?? '')
    && (a.customerId ?? '') === (b.customerId ?? '');
}

/**
 * Drops no-op knowledge-graph refreshes, then collapses directly consecutive
 * identical entries into one group with a counter. Input order is kept
 * (feeds arrive newest first, so each group shows its newest entry).
 */
export function groupActivityFeed<T extends FeedActivity>(activities: readonly T[]): ActivityGroup<T>[] {
  const groups: ActivityGroup<T>[] = [];
  for (const a of activities) {
    if (isNoopKnowledgeGraphRefresh(a)) continue;
    const last = groups.length > 0 ? groups[groups.length - 1] : undefined;
    if (last && sameEntry(last.activity, a)) {
      last.count += 1;
    } else {
      groups.push({ activity: a, count: 1 });
    }
  }
  return groups;
}
