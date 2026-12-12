import type { RawAweme } from '../src/lib/douyinParser';

type ActivityMode = 'like' | 'collect';

const DAY_MS = 86_400_000;
const UTC_8 = 8 * 3_600_000;
const timeKeys = {
  like: ['digg_time', 'like_time', 'favorite_time', 'user_digg_time', 'user_digged_time', 'liked_at', 'digged_at', 'user_like_time', 'digg_timestamp'],
  collect: ['collect_time', 'collection_time', 'user_collect_time', 'collected_at', 'collect_timestamp'],
};

// Offsets, IDs and zero sentinels must never be compared to a Unix date.
function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const digits = String(value).trim();
  if (!/^\d{10}(?:\d{3}){0,3}$/.test(digits)) return;
  const ms = Number(digits.padEnd(13, '0').slice(0, 13));
  if (ms >= Date.UTC(2016, 0, 1) && ms <= Date.now() + DAY_MS) return ms;
}

function actionTime(item: RawAweme, mode: ActivityMode): number | undefined {
  const fields = item as Record<string, unknown>;
  const details = mode === 'like' ? ['digg_info', 'like_info', 'favorite_info'] : ['collect_info', 'collection_info'];
  for (const source of [fields, fields.status, fields.user_action, ...details.map((key) => fields[key])]) {
    if (!source || typeof source !== 'object') continue;
    const record = source as Record<string, unknown>;
    for (const key of [...timeKeys[mode], 'action_time']) {
      const ms = timestamp(record[key]) ?? timestamp(record[key + '_ms']);
      if (ms !== undefined) return ms;
    }
  }
}

// A pagination offset can coexist with a timestamp in a separate cursor.
// Never replace the original pagination token with a guessed date.
export function activityTimeCursor(data: Record<string, unknown>, primary?: string): string | undefined {
  for (const value of [primary, data.max_cursor, data.cursor, data.next_cursor, data.time_cursor]) {
    if (timestamp(value) !== undefined) return String(value).trim();
  }
}

export interface ActivityMatch {
  actionDate?: string;
  actionDateUncertain?: boolean;
  filteredByPublishDate?: boolean;
}

interface Boundary {
  before: number;
  keepOlder: boolean;
  ids: string[];
  cursorLength: number;
}

export class ActivityDates {
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly boundaries: Boundary[] = [];
  private readonly mode: ActivityMode;
  private upper = Infinity;
  private ordered = true;
  usedPublishDate = false;

  constructor(mode: ActivityMode, start?: string, end?: string) {
    this.mode = mode;
    this.label = mode === 'like' ? '点赞' : '收藏';
    this.start = start ? Date.parse(start + 'T00:00:00+08:00') : -Infinity;
    this.end = end ? Date.parse(end + 'T00:00:00+08:00') + DAY_MS : Infinity;
  }

  // A time cursor bounds a page. It is not the action date of each work on it.
  page(items: RawAweme[], cursor?: string): Map<RawAweme, ActivityMatch> {
    const matches = new Map<RawAweme, ActivityMatch>();
    if (!items.length) return matches;
    const times = items.map((item) => actionTime(item, this.mode));
    const known = times.filter((t): t is number => t !== undefined);
    if (known.some((t, i) => t > (i ? known[i - 1] : this.upper))) this.ordered = false;

    const next = timestamp(cursor);
    const cursorValid = next !== undefined && next <= this.upper &&
      known.every((t) => t >= next) && this.ordered;
    const lower = cursorValid ? next : -Infinity;
    const upper = Math.min(Date.now(), this.ordered ? this.upper : Infinity);
    const crossesStart = Number.isFinite(this.start) && lower < this.start && upper >= this.start;
    const crossesEnd = Number.isFinite(this.end) && lower < this.end && upper >= this.end;
    const unknown = times.length !== known.length;

    if (unknown && cursorValid) {
      const cursorLength = String(cursor).trim().length;
      const ids = items.map((item) => String(item.aweme_id || ''));
      if (crossesStart) this.boundaries.push({ before: this.start, keepOlder: false, ids, cursorLength });
      if (crossesEnd) this.boundaries.push({ before: this.end, keepOlder: true, ids, cursorLength });
    }

    items.forEach((item, i) => {
      const ms = times[i];
      if (ms !== undefined) {
        if (ms >= this.start && ms < this.end) {
          matches.set(item, { actionDate: new Date(ms + UTC_8).toISOString().slice(0, 10) });
        }
      } else if (!cursorValid) {
        // Only use a real publication timestamp, never a synthetic "today".
        const published = timestamp(item.create_time);
        if (published === undefined) {
          matches.set(item, { actionDateUncertain: true });
        } else {
          this.usedPublishDate = true;
          if (published >= this.start && published < this.end) {
            matches.set(item, { filteredByPublishDate: true });
          }
        }
      } else if (lower < this.end && upper >= this.start) {
        matches.set(item, crossesStart || crossesEnd ? { actionDateUncertain: true } : {});
      }
    });

    // Re-evaluate each page, even after crossing the start date. The user
    // can continue past a gap to look for later matches in an unsorted list.
    if (this.ordered) this.upper = cursorValid ? lower : known.at(-1) ?? this.upper;
    return matches;
  }
}

// A read starting at the day boundary must overlap the original page in a
// contiguous suffix. An unrelated result cannot be used to classify that page.
export function olderSuffix(ids: string[], returned: string[]): Set<string> | undefined {
  if (!returned.length || !returned[0]) return;
  const index = ids.indexOf(returned[0]);
  // The server may ignore the supplied cursor and repeat the original page.
  if (index <= 0) return;
  const suffix = ids.slice(index);
  if (suffix.some((id, i) => !id || id !== returned[i])) return;
  return new Set(suffix);
}
