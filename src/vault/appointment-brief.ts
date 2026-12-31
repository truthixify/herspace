import { noteKeptBrief } from '../qualification/activity.js';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { localTime } from '../domain/dates.js';
import { evaluateClinicalSafety } from '../domain/safety.js';
import { deviceScreen } from '../domain/check-in.js';
import { HTTPError } from '../server/http.js';
import { appointments } from '../storage/appointments.js';
import { dateRange, questions, references } from '../domain/visits.js';
import { transaction } from '../storage/db.js';
import { trackingFor } from '../storage/episodes.js';
import { requireReading } from '../storage/notices.js';
import { catalog, selectedEntries, type Context } from './selection.js';
import { renderPreview, visitPage, type Section } from './visit-page.js';

const selection = z
  .strictObject({
    appointmentId: z.uuid().nullable(),
    appointmentRevision: z.int().positive().nullable(),
    range: dateRange,
    selected: references,
    includeAppointment: z.boolean(),
    questions,
    omissions: z.strictObject({
      stamp: z.string().regex(/^[0-9a-f]{64}$/),
      count: z.int().nonnegative(),
    }),
  })
  .refine(
    (s) =>
      !!s.appointmentId === !!s.appointmentRevision && (!s.includeAppointment || !!s.appointmentId),
  );
export type Selection = z.infer<typeof selection>;
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), selection, ...deviceScreen.shape }),
  z.strictObject({ action: z.literal('keep'), previewId: z.uuid(), selection }),
]);
const headings = {
  episode: 'Pregnancy history',
  period: 'Periods',
  log: 'Check-ins',
  movement: 'Reported movements',
  care: 'Care and how it felt',
  report: 'Reviewed results',
};
function choose(context: Context, input: Selection) {
  const { profile, store } = context;
  const { appointmentId, appointmentRevision, range, selected, questions, omissions } = input;
  const sections: Section[] = [];
  if (appointmentId) {
    const visit = appointments(store.profiles.connection(), profile.id, appointmentId)[0];
    if (!visit || visit.cancelledAt || visit.revision !== appointmentRevision)
      throw new HTTPError(
        409,
        'Your appointment changed or was cancelled. Compare the latest visit before preparing a new brief.',
      );
    if (input.includeAppointment)
      sections.push({
        heading: 'My visit',
        lines: [[visit.title, visit.date, visit.time, visit.zone].filter(Boolean).join(' · ')],
      });
  }
  if (questions.length) sections.push({ heading: 'My questions', lines: questions });
  const { items, stamp } = catalog(context, range);
  const choices = selectedEntries(items, selected);
  if (omissions.stamp !== stamp || omissions.count !== items.length - choices.length)
    throw new HTTPError(
      409,
      'The list of included or omitted entries changed. Compare the latest list before saving.',
    );
  for (const [kind, heading] of Object.entries(headings)) {
    const lines = choices.filter((c) => c.ref.kind === kind).map((c) => c.date + ' · ' + c.line);
    if (lines.length) sections.push({ heading, lines });
  }
  if (!sections.length)
    throw new HTTPError(422, 'Add a question, an appointment or a dated entry first.');
  return sections;
}
export async function appointmentBrief(context: Context, body: unknown, check: () => void) {
  const { profile, now, store } = context;
  const db = store.records.connection(),
    owner = profile.id;
  const args = request.parse(body),
    input = args.selection;
  const keeping = args.action === 'keep';
  const id = keeping ? args.previewId : randomUUID();
  const at = now.toISOString();
  const existing = () =>
    db
      .prepare(
        'SELECT digest,previewed_at FROM brief_selections WHERE profile_id=? AND source_id=?',
      )
      .get(owner, id);
  const proof = () =>
    db
      .prepare(
        'SELECT digest,created_at FROM brief_previews WHERE profile_id=? AND id=? AND expires_at>?',
      )
      .get(owner, id, at);
  const issued = keeping ? (proof()?.created_at ?? existing()?.previewed_at) : at;
  if (!issued)
    throw new HTTPError(409, 'This preview expired. Read a fresh preview before saving.');
  const date = new Date(String(issued));
  const sections = choose(context, input);
  const { pdf, markdown } = await visitPage(input.range, sections, date);
  check();
  const page = keeping ? undefined : await renderPreview(pdf);
  check();
  const digest = createHash('sha256')
    .update(JSON.stringify([owner, id, issued, input, markdown]))
    .update(pdf)
    .digest('hex');
  return transaction(db, () => {
    const current = store.profiles.get(owner);
    if (
      !current ||
      JSON.stringify(choose({ ...context, profile: current }, input)) !== JSON.stringify(sections)
    )
      throw new HTTPError(
        409,
        'A selected entry changed during preparation. Compare your choices again.',
      );
    if (!keeping) {
      const today = localTime(now, current.timezone).date;
      const safety = evaluateClinicalSafety({
        mode: current.mode,
        currentOrRecentPregnancy:
          trackingFor(store, current, today).currentOrRecentPregnancy ||
          args.currentOrRecentPregnancy,
        minimumLevel: args.minimumLevel,
        text: input.questions.join('. '),
      });
      if (safety.level === 'urgent') requireReading(db, owner, safety, now);
      const expires = new Date(now.getTime() + 30 * 60000).toISOString();
      db.prepare('DELETE FROM brief_previews WHERE expires_at<=?').run(at);
      db.prepare('INSERT INTO brief_previews VALUES(?,?,?,?,?)').run(
        owner,
        id,
        digest,
        at,
        expires,
      );
      return {
        preview: true as const,
        page,
        previewId: id,
        expires,
        markdown,
        pdfBase64: pdf.toString('base64'),
        safety,
      };
    }
    const saved = existing();
    if (saved) {
      const row = store.records.get(id);
      const file = db
        .prepare('SELECT * FROM brief_files WHERE profile_id=? AND source_id=?')
        .get(owner, id);
      if (
        !row ||
        row.profile_id !== owner ||
        saved.digest !== digest ||
        file?.outdated ||
        !(file?.pdf instanceof Uint8Array) ||
        !pdf.equals(file.pdf) ||
        row.extracted_text !== markdown
      )
        throw new HTTPError(409, 'This saved brief has changed. Open it in Vault to review.');
      return {
        preview: false as const,
        record: row,
        markdown,
        pdf,
        destination: String(file.destination),
        replayed: true,
      };
    }
    if (proof()?.digest !== digest)
      throw new HTTPError(
        409,
        'These choices differ from the preview. Review a new copy before saving.',
      );
    const day = localTime(date, current.timezone).date;
    const record = store.records.create({
      id,
      profile_id: owner,
      box_file_id: 'local-' + id,
      filename: 'Visit Brief ' + day + ' ' + id.slice(0, 8) + '.pdf',
      record_kind: 'visit_brief',
      recorded_date: day,
      extracted_text: markdown,
      biomarkers_json: [],
      summary: 'Visit brief',
      pinecone_synced: 0,
      created_at: at,
    });
    db.prepare(
      "INSERT INTO brief_files(profile_id,source_id,pdf,destination) VALUES(?,?,?,'local')",
    ).run(owner, id, pdf);
    db.prepare('DELETE FROM brief_sources WHERE profile_id=? AND brief_id=?').run(owner, id);
    const add = db.prepare('INSERT OR IGNORE INTO brief_sources VALUES(?,?,?)');
    if (input.appointmentId) add.run(owner, id, input.appointmentId);
    for (const row of input.selected) add.run(owner, id, row.id);
    db.prepare('INSERT INTO brief_selections VALUES(?,?,?,?,?)').run(
      owner,
      id,
      JSON.stringify(input),
      digest,
      issued,
    );
    db.prepare('DELETE FROM brief_previews WHERE profile_id=? AND id=?').run(owner, id);
    noteKeptBrief(db, id);
    return {
      preview: false as const,
      record,
      markdown,
      pdf,
      destination: 'local',
      replayed: false,
    };
  });
}
