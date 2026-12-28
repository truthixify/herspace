import { z } from 'zod';

const dayMs = 86400000;
const day = (date: string) => Date.parse(z.iso.date().parse(date)) / dayMs;

export function daysBetween(start: string, end: string) {
  return day(end) - day(start);
}

export function addDays(date: string, count: number) {
  return new Date((day(date) + count) * dayMs).toISOString().slice(0, 10);
}

const formatters = new Map<string, Intl.DateTimeFormat>();
export function localTime(now: Date, timeZone: string) {
  const formatter =
    formatters.get(timeZone) ??
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  if (formatters.size >= 512) formatters.clear();
  formatters.set(timeZone, formatter);
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}
