import { useState } from 'react';
import { localTime } from '../../../src/domain/dates';
import type { Cycle } from '../../../src/domain/cycle';
import type { HistoryItem } from '../../../src/server/history';
import type { FutureReminder, ReminderSchedule } from '../../../src/domain/reminder-plan';
import { shortDate, errorMessage, useApi, type State } from '../api';
import { EntryFacts } from './Correction';

export function EstimateBasis({ cycle }: { cycle: Cycle }) {
  const { starts, intervals, limited, varies } = cycle.evidence;
  return (
    <div className="flow">
      <small>
        {!intervals.length
          ? 'Only one period start is recorded. This estimate uses your profile’s cycle length.'
          : intervals.length === 1
            ? 'Only one interval is recorded. The next cycle could differ.'
            : varies
              ? 'Recorded intervals range from ' +
                Math.min(...intervals) +
                ' to ' +
                Math.max(...intervals) +
                ' days. The next date is less certain.'
              : 'Your next cycle can still differ.'}
        {limited
          ? ' The estimate is limited to ' +
            cycle.cycleLength +
            ' days. Your recorded dates stay unchanged.'
          : ''}{' '}
        Calendar estimates can’t confirm ovulation or prevent pregnancy.
      </small>
      <details className="calendar-info">
        <summary>How this is estimated</summary>
        <p>
          {starts.length === 1 ? 'Recorded start' : 'Recorded starts'} ·{' '}
          {starts.map((date) => shortDate(date, true)).join(' · ')}
        </p>
        {intervals.length > 0 && (
          <p>
            Days between starts · {intervals.join(', ')}. We average these intervals and round to
            the nearest day within 21 to 45 days.
          </p>
        )}
        <p>
          Phase estimates use a {cycle.periodLength}-day period from your settings and count back 14
          days from the next estimated start. They don’t measure ovulation.
        </p>
      </details>
    </div>
  );
}
const names: Record<FutureReminder['kind'], string> = {
  care_timer: 'Care interval',
  hydration: 'Water break',
  gentle_checkin: 'Check-in',
  appointment_prep: 'Visit preparation',
  prenatal_vitamin: 'Prenatal routine',
  relief_checkin: 'Comfort follow-up',
  period_upcoming: 'Period preparation',
};
export function planned(plan: ReminderSchedule) {
  return plan.items.map((row) => ({
    ...row,
    ...localTime(new Date(row.dueAt), plan.timeZone),
    label: names[row.kind],
  }));
}
function plansChanged(a: ReminderSchedule, b: ReminderSchedule) {
  const other = new Map(b.items.map((item) => [item.id, item]));
  return planned(a).filter(
    (r) => other.get(r.id)?.dueAt !== r.dueAt || other.get(r.id)?.status !== r.status,
  );
}
export function changeSummary(a: State, b: State) {
  const changes: string[] = [];
  if (a.cycle?.nextPeriodDate !== b.cycle?.nextPeriodDate) {
    const next = (s: State) => (s.cycle ? shortDate(s.cycle.nextPeriodDate, true) : 'no estimate');
    changes.push('Next estimate · ' + next(a) + ' → ' + next(b));
  }
  if (a.kicksToday !== b.kicksToday)
    changes.push('Movements today · ' + a.kicksToday + ' → ' + b.kicksToday);
  if (a.suggestions.map((s) => s.id).join() !== b.suggestions.map((s) => s.id).join())
    changes.push('Your current Care suggestions changed.');
  const briefs = b.records.filter(
    (r) => r.outdated && a.records.some((old) => old.id === r.id && !old.outdated),
  );
  if (briefs.length)
    changes.push(
      briefs.length +
        ' visit ' +
        (briefs.length === 1 ? 'brief needs' : 'briefs need') +
        ' a new version.',
    );
  for (const [before, after, action] of [
    [a, b, 'Removed'],
    [b, a, 'Planned'],
  ] as const) {
    for (const r of plansChanged(before.reminderSchedule, after.reminderSchedule)) {
      changes.push(
        action +
          ' · ' +
          r.label +
          ' · ' +
          shortDate(r.date, true) +
          ' · ' +
          r.time +
          ' ' +
          before.reminderSchedule.timeZone,
      );
    }
  }
  return changes;
}
export function VersionReview({ item }: { item: HistoryItem }) {
  const api = useApi();
  const [prior, show] = useState<HistoryItem>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const position = prior?.revision ?? item.revision;
  if (
    item.revision < 2 ||
    !['log', 'movement', 'care', 'period', 'appointment', 'conversation'].includes(item.kind)
  )
    return null;
  async function read(version: number) {
    setBusy(true);
    report('');
    try {
      const row = await api<HistoryItem>(
        'history/' + item.kind + '/' + encodeURIComponent(item.id) + '?version=' + version,
      );
      if (row.revision !== version || row.id !== item.id || row.kind !== item.kind)
        throw new Error('Couldn’t confirm this version.');
      show(row);
    } catch (e) {
      show(undefined);
      report(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="flow" aria-label="Version history">
      {prior && (
        <div className="access-note">
          <h3>Earlier version {prior.revision}</h3>
          <EntryFacts item={prior} />
          <small>Recorded in {prior.timeZone}. The current version is unchanged.</small>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {position > 1 && (
        <button className="text-btn" disabled={busy} onClick={() => void read(position - 1)}>
          View version {position - 1}
        </button>
      )}
      {prior && (
        <button className="text-btn" disabled={busy} onClick={() => show(undefined)}>
          Hide earlier version
        </button>
      )}
    </section>
  );
}
