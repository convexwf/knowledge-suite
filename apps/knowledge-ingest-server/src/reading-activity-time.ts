import type { ReadingActivityQuery, ReadingActivityRange } from "@uknowledge/knowledge-schema";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function readingActivityBuckets(query: ReadingActivityQuery): ReadingActivityRange[] {
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: query.timeZone,
    timeZoneName: "longOffset"
  });
  const offsetAt = (time: number): number => {
    const offset = clock.formatToParts(time).find((part) => part.type === "timeZoneName")?.value;
    const match = offset?.match(/^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/);
    if (!match) return 0;
    const [, sign, hours, minutes, seconds] = match;
    return (sign === "-" ? -1 : 1) * (Number(hours) * HOUR + Number(minutes) * 60_000 + Number(seconds ?? 0) * 1000);
  };
  const unit = query.bucket === "hour" ? HOUR : DAY;
  const buckets: ReadingActivityRange[] = [];
  let start = query.from;
  let cursor = start;
  while (cursor < query.to) {
    const offset = offsetAt(cursor);
    const localBucket = Math.floor((cursor + offset) / unit);
    const next = Math.min((localBucket + 1) * unit - offset, query.to);
    if (offsetAt(next) !== offset) {
      // Find the transition before the expected local clock boundary.
      let left = cursor;
      let right = next;
      while (right - left > 1) {
        const midpoint = Math.floor((left + right) / 2);
        if (offsetAt(midpoint) === offset) left = midpoint;
        else right = midpoint;
      }
      cursor = right;
      if (query.bucket === "day" && cursor < query.to
          && Math.floor((cursor + offsetAt(cursor)) / DAY) === localBucket) continue;
    } else {
      cursor = next;
    }
    buckets.push({ from: start, to: cursor });
    if (buckets.length > 400) throw new RangeError("A query can contain at most 400 buckets");
    start = cursor;
  }
  return buckets;
}
