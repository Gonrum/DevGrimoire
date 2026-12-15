/** The place a chat message is asked at, read from the URL (same shape as the backend). */
export type ChatPlaceInput = { projectId?: string; customerId?: string; page?: string };

const HEX24 = /^[0-9a-f]{24}$/i;

/**
 * Reads the place from a location: `/projects/:id[/*]` gives the project,
 * `/customers/:id[/*]` the customer (ids must be 24-hex), `?tab=` the page.
 * Any other path yields no place.
 */
export function placeFromLocation(pathname: string, search: string): ChatPlaceInput {
  const m = /^\/(projects|customers)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!m || !HEX24.test(m[2])) return {};
  const place: ChatPlaceInput = m[1] === 'projects' ? { projectId: m[2] } : { customerId: m[2] };
  const tab = new URLSearchParams(search).get('tab');
  if (tab) place.page = tab;
  return place;
}
