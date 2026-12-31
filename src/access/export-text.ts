import type { PortableHistory } from './exports.js';

const headings = {
  log: 'Check-in',
  movement: 'Movement',
  period: 'Period',
  appointment: 'Appointment',
  report: 'Report or visit brief',
  care: 'Care session',
  conversation: 'Conversation',
};

const labels: Record<string, string> = {
  pain_level: 'Pain',
  pain_before: 'Pain before',
  pain_after: 'Pain after',
  energy_level: 'Energy',
  sleep_hours: 'Sleep',
  hydration_glasses: 'Hydration',
  fetal_kicks: 'Reported movements',
  symptoms: 'Symptoms',
  free_text: 'Notes',
  declined: 'Prefer not to say',
  elapsedMs: 'Elapsed time',
  durationMs: 'Planned duration',
  changedAt: 'Changed at',
  helped: 'Helpfulness',
};

function label(key: string) {
  return (
    labels[key] ??
    key
      .replace(/_json$/, '')
      .replaceAll('_', ' ')
      .replace(/^[a-z]/, (s) => s.toUpperCase())
  );
}
function linesFor(value: unknown, units: Record<string, string>, depth = 1): string[] {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  if (!value || typeof value !== 'object') return lines;
  for (const [key, item] of Object.entries(value)) {
    if (
      key === 'profile_id' ||
      item === null ||
      item === '' ||
      item === undefined ||
      (Array.isArray(item) && item.length === 0)
    )
      continue;
    const title = Array.isArray(value) ? 'Item ' + (Number(key) + 1) : label(key);
    if (typeof item === 'object') {
      if (Array.isArray(item) && item.every((v) => typeof v === 'string')) {
        lines.push(
          indent +
            title +
            '  ' +
            item.map((v) => v.replaceAll('_', ' ').replace(/[\r\n]+/g, ' ')).join(', '),
        );
      } else {
        const next = linesFor(item, units, depth + 1);
        if (next.length) lines.push(indent + title, ...next);
      }
      continue;
    }
    const unit = typeof item === 'number' ? units[key] : undefined;
    let text = String(item).replace(/\r\n?|\n/g, '\n' + indent + '  ');
    if (key === 'helped' && typeof item === 'number')
      text = item === 1 ? 'Helpful' : item === -1 ? 'Unhelpful' : 'Unsure';
    else if (unit) text += ' ' + unit;
    lines.push(indent + title + '  ' + text);
  }
  return lines;
}

export function readableHistory(data: PortableHistory) {
  const output = [
    'HerSpace • Private health history',
    'Prepared ' + data.generatedAt,
    'Keep this file private. It contains sensitive records and previous versions.',
    'Dates use the recorded local day. Times ending in Z are in UTC.',
    'Each source ID links an entry to its earlier revisions and related records.',
    '',
    'PROFILE',
    ...linesFor(data.profile, data.units),
    '',
    'TIMELINE',
  ];
  const entries = new Map<string, Record<string, unknown>>();
  const collections: Record<
    PortableHistory['sources'][number]['section'],
    Record<string, unknown>[]
  > = {
    check_ins: data.check_ins,
    periods: data.periods,
    appointments: data.appointments,
    care: data.care,
    conversations: data.conversations,
    reports: data.reports,
  };
  for (const [section, records] of Object.entries(collections))
    for (const record of records) entries.set(section + '/' + String(record.id), record);
  if (!data.sources.length) output.push('No entries.');
  for (const source of data.sources) {
    const record = entries.get(source.section + '/' + source.source_id);
    if (!record) throw new Error('Incomplete history export.');
    const { id, ...fields } = record;
    output.push(
      '',
      String(source.local_date) +
        ' · ' +
        headings[source.kind] +
        ' · Revision ' +
        String(source.revision),
      '  Source ID  ' + source.source_id,
      '  Recorded  ' +
        String(source.occurred_at) +
        ' · ' +
        String(source.time_zone) +
        ' · ' +
        String(source.origin),
      '  Received  ' + String(source.received_at),
    );
    if (source.episode_id) output.push('  Pregnancy episode  ' + String(source.episode_id));
    output.push(...linesFor(fields, data.units));
  }
  output.push(
    '',
    'CORRECTIONS',
    'These earlier versions were replaced. The timeline shows current entries.',
  );
  if (!data.corrections.length) output.push('No corrections.');
  for (const change of data.corrections)
    output.push(
      '',
      'Source ID  ' + change.source_id,
      'Replaced revision ' + change.revision + ' on ' + change.changed_at,
      ...linesFor(change.snapshot, data.units),
    );
  const indexed = new Set<string>([
    'schemaVersion',
    'generatedAt',
    'profile',
    'sources',
    'corrections',
    'check_ins',
    'periods',
    'appointments',
    'care',
    'conversations',
    'reports',
  ]);
  for (const [title, values] of Object.entries(data)) {
    if (indexed.has(title)) continue;
    output.push('', label(title).toUpperCase());
    if (title === 'extractions')
      output.push(
        'Original report text and machine-extracted values may contain errors. See report reviews for corrections.',
      );
    if (!Array.isArray(values)) output.push(...linesFor(values, {}));
    else if (!values.length) output.push('No entries.');
    else for (const item of values) output.push(...linesFor(item, data.units), '');
  }
  return output.join('\n') + '\n';
}
