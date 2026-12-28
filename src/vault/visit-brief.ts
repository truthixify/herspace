import { trackingFor, cycleFor, sourceMatches } from '../storage/episodes.js';
import { randomUUID } from 'node:crypto';
import type { BoxVaultClient } from '../connectors/box.js';
import type { Profile, Store } from '../storage/repositories.js';
import { addDays, localTime } from '../domain/dates.js';
import { formatBiomarker } from './pdf-extractor.js';
import { renderPdf } from './pdf.js';

const title = 'Next OB-GYN Visit Brief';
type Section = { title: string; lines: string[] };
function concise(value: string, length = 78) {
  const line = value.replace(/\s+/g, ' ').trim();
  if (line.length <= length) return line;
  const prefix = line.slice(0, length - 3);
  const breakAt = prefix.lastIndexOf(' ');
  return (breakAt > length / 2 ? prefix.slice(0, breakAt) : prefix) + '...';
}

function briefSections(store: Store, profile: Profile, today: string): Section[] {
  const scope = { profile_id: profile.id };
  const start = addDays(today, -59);
  const recent = (date: string) => date >= start && date <= today;
  const tracking = trackingFor(store, profile, today);
  const logs = store.logs
    .list(scope)
    .filter((l) => recent(l.log_date) && sourceMatches(store, profile.id, l.id, tracking))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const periods = store.periods
    .list(scope)
    .filter((p) => p.start_date <= today)
    .sort((a, b) => b.start_date.localeCompare(a.start_date));
  const cycle = cycleFor(store, profile, today, tracking);
  const pregnancy = tracking.pregnancy;
  const kicks = logs.flatMap((l) => (l.fetal_kicks === null ? [] : [l.fetal_kicks]));
  const mode = profile.mode === 'pregnancy' ? 'Pregnancy' : 'Cycle';
  const summary =
    profile.mode === 'pregnancy'
      ? [
          pregnancy
            ? `Week ${pregnancy.gestationalWeeks}, day ${pregnancy.remainderDays}  /  Trimester ${pregnancy.trimester}  /  Due ${pregnancy.estimatedDueDate}`
            : tracking.status === 'paused'
              ? 'Updates paused'
              : tracking.status === 'beyond-range'
                ? 'Review the estimated dates with your care team.'
                : 'Pregnancy dates not recorded',
          kicks.length
            ? `Recorded movements: ${kicks.reduce((a, b) => a + b, 0)} across ${kicks.length} ${kicks.length === 1 ? 'check-in' : 'check-ins'}. No clinical threshold inferred.`
            : 'No movement counts recorded.',
        ]
      : [
          cycle
            ? `Day ${cycle.cycleDay}  /  Average cycle ${cycle.cycleLength} days  /  Estimated next start ${cycle.nextPeriodDate}`
            : 'Cycle dates not recorded',
          'Recent starts: ' +
            (periods
              .slice(0, 3)
              .map((p) => p.start_date)
              .join(', ') ||
              profile.last_period_start ||
              'None recorded'),
        ];
  const counts = new Map<string, number>();
  for (const log of logs)
    for (const symptom of new Set(log.symptoms_json))
      counts.set(symptom, (counts.get(symptom) ?? 0) + 1);
  const top = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, n]) => name.replaceAll('_', ' ') + ' (' + n + ')');
  const pain = logs.flatMap((l) => (l.pain_level === null ? [] : [l.pain_level]));
  const painLine =
    pain.length === 1
      ? `One pain score recorded: ${pain[0]} out of 10.`
      : pain.length
        ? `Pain out of 10: first ${pain[0]}, latest ${pain.at(-1)}, peak ${Math.max(...pain)} across ${pain.length} entries.`
        : 'No pain scores recorded.';
  const relief = store.sessions
    .list(scope)
    .filter(
      (s) =>
        s.completed_at &&
        recent(localTime(new Date(s.completed_at), profile.timezone).date) &&
        s.helped === 1,
    );
  const wins = [
    ...new Set(
      relief.map(
        (s) =>
          s.activity_title +
          (s.pain_before !== null && s.pain_after !== null
            ? `  /  pain ${s.pain_before} to ${s.pain_after}`
            : ''),
      ),
    ),
  ].slice(0, 3);
  const labs = store.records
    .list(scope)
    .filter((row) => row.record_kind !== 'visit_brief')
    .sort((a, b) => b.recorded_date.localeCompare(a.recorded_date))
    .flatMap((row) =>
      row.biomarkers_json.map((b) => ({
        date: row.recorded_date,
        b,
        flagged: b.flag === 'low' || b.flag === 'high',
      })),
    )
    .sort((a, b) => Number(b.flagged) - Number(a.flagged));
  const highlights = labs.slice(0, 5).map(({ date, b }) => `${date}     ${formatBiomarker(b)}`);
  const caution = store.conversations
    .list({ ...scope, safety_level: 'caution' })
    .filter((c) => recent(localTime(new Date(c.created_at), profile.timezone).date));
  const questions = [
    ...caution.slice(0, 2).map((c) => 'Can we review this? ' + concise(c.transcript, 66)),
    ...(labs.some((l) => l.flagged) ? ['Which flagged results need follow-up, and when?'] : []),
    ...(profile.mode === 'pregnancy' && pregnancy ? [pregnancy.milestone.question] : []),
    'What changes in these symptoms should prompt a call?',
    'Which comfort activities are appropriate for me?',
  ];
  return [
    { title: mode + ' overview', lines: summary },
    { title: 'Symptoms and pain', lines: [top.join(', ') || 'No symptoms logged.', painLine] },
    {
      title: 'What helped',
      lines: wins.length ? wins : ['No activities marked helpful in this window.'],
    },
    {
      title: 'Record highlights',
      lines: highlights.length ? highlights : ['No lab measurements on file.'],
    },
    { title: 'Questions for my visit', lines: [...new Set(questions)].slice(0, 4) },
  ];
}

export async function buildVisitBrief(store: Store, profile: Profile, now: Date) {
  const today = localTime(now, profile.timezone).date;
  const sections = briefSections(store, profile, today);
  const range = `${addDays(today, -59)} to ${today}`;
  const name = concise(profile.display_name, 35);
  const markdown = [
    `# ${title}`,
    `${name} · ${range}`,
    ...sections.map((s) => '## ' + s.title + '\n' + s.lines.map((line) => '- ' + line).join('\n')),
    'Personal tracking summary for discussion with a clinician. Check results against the original reports.',
  ].join('\n\n');
  const pdf = await renderPdf(title, (doc) => {
    const width = doc.page.width - 96;
    const rule = (y: number) =>
      doc
        .moveTo(48, y)
        .lineTo(48 + width, y)
        .lineWidth(0.7)
        .strokeColor('#d9d0c5')
        .stroke();
    doc.rect(0, 0, doc.page.width, 138).fill('#f7f3ee');
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#3f6250')
      .text('HERSPACE     /     PERSONAL CARE', 48, 35, { characterSpacing: 1.1 });
    doc.font('Times-Roman').fontSize(30).fillColor('#1f1a17').text(title, 48, 57);
    doc
      .font('Helvetica')
      .fontSize(11)
      .fillColor('#5c524b')
      .text(name, 48, 102, { width: 235, height: 16, ellipsis: true });
    doc.text(range, 285, 102, { align: 'right', width: width - 237 });
    let y = 161;
    for (const section of sections) {
      doc.font('Times-Roman').fontSize(18).fillColor('#3f6250').text(section.title, 48, y);
      y += 27;
      doc.font('Helvetica').fontSize(11.5).fillColor('#1f1a17');
      for (const line of section.lines) {
        doc.text(concise(line, 87), 48, y, { width, height: 16, ellipsis: true });
        y += 19;
      }
      rule(y + 4);
      y += 23;
    }
    doc
      .font('Helvetica')
      .fontSize(9.5)
      .fillColor('#5c524b')
      .text(
        'Self-reported observations for discussion. Check results against the original reports.',
        48,
        774,
      );
    doc.text('1 / 1', 510, 774, { align: 'right', width: 36 });
  });
  return { today, markdown, pdf };
}

export async function generateVisitBrief(
  store: Store,
  box: BoxVaultClient | undefined,
  profile: Profile,
  now: Date,
) {
  const { today, markdown, pdf } = await buildVisitBrief(store, profile, now);
  const id = randomUUID();
  const name = `Visit Brief ${today} ${id.slice(0, 8)}`;
  let destination: 'local' | 'box' | 'partial' | 'failed' = 'local';
  let file = { id: 'local-' + id, name: name + '.pdf' };
  if (box) {
    try {
      const { briefs } = await box.ensureFolderStructure();
      file = await box.uploadFile({
        folderId: briefs,
        filename: name + '.pdf',
        contentType: 'application/pdf',
        bytes: pdf,
      });
      destination = 'partial';
      await box.uploadFile({
        folderId: briefs,
        filename: name + '.md',
        contentType: 'text/markdown',
        bytes: Buffer.from(markdown),
      });
      destination = 'box';
    } catch {
      if (destination !== 'partial') destination = 'failed';
    }
  }
  const record = store.records.create({
    id,
    profile_id: profile.id,
    box_file_id: file.id,
    filename: file.name,
    record_kind: 'visit_brief',
    recorded_date: today,
    extracted_text: markdown,
    biomarkers_json: [],
    summary: title,
    pinecone_synced: 0,
    created_at: now.toISOString(),
  });
  return { record, markdown, pdf, destination };
}
