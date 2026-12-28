import { addDays, localTime } from './dates.js';
import type { Profile } from '../storage/repositories.js';

export function isQuiet(profile: Profile, time: string) {
  const { quiet_hours_start: start, quiet_hours_end: end } = profile;
  return start <= end ? time >= start && time < end : time >= start || time < end;
}
const minute = 60000;
const cache = new Map<string, string>();
function wall(ms: number, timeZone: string) {
  const { date, time } = localTime(new Date(ms), timeZone);
  return Date.parse(date + 'T' + time + ':00Z');
}

export function wallTime(date: string, time: string, zone: string) {
  const key = [date, time, zone].join('|');
  const found = cache.get(key);
  if (found) return found;
  const target = Date.parse(date + 'T' + time + ':00Z');
  const offsets = [-1, 0, 1]
    .map((day) => target + day * 86400000)
    .map((instant) => wall(instant, zone) - instant);
  const options = [...new Set(offsets)].map((offset) => target - offset).sort((a, b) => a - b);
  // Pick the first occurrence of a repeated local time and the first valid minute after a gap.
  let selected = options.find((ms) => wall(ms, zone) === target);
  if (selected === undefined) {
    for (let ms = options[0]!; ms <= options.at(-1)!; ms += minute) {
      if (wall(ms, zone) >= target) {
        selected = ms;
        break;
      }
    }
  }
  if (selected === undefined) throw new RangeError('Cannot resolve the local time.');
  const result = new Date(selected).toISOString();
  if (cache.size >= 2048) cache.clear();
  cache.set(key, result);
  return result;
}

export function outsideQuiet(profile: Profile, instant: string) {
  const { date, time } = localTime(new Date(instant), profile.timezone);
  if (!isQuiet(profile, time)) return instant;
  const end = profile.quiet_hours_end;
  const resolved = wallTime(time >= end ? addDays(date, 1) : date, end, profile.timezone);
  if (resolved > instant && !isQuiet(profile, localTime(new Date(resolved), profile.timezone).time))
    return resolved;
  // A repeated hour can put wake time in the past. A gap can swallow the entire active window.
  let ms = Math.max(
    Date.parse(resolved),
    Math.floor(Date.parse(instant) / minute) * minute + minute,
  );
  while (isQuiet(profile, localTime(new Date(ms), profile.timezone).time)) ms += minute;
  return new Date(ms).toISOString();
}
