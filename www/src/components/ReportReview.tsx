import { LoadingText } from './LoadingText';
import type { locateValues, reviewPermissions } from '../../../src/vault/evidence';
import { useId, useState, type FormEvent } from 'react';
import { reportValueProblem } from '../../../src/vault/documents';
import { Check } from 'lucide-react';
import type { ResultDecision } from '../../../src/vault/review';
import { ApiFailure, errorMessage, useApi, type State } from '../api';
import type { VaultRecord } from './RecordViewer';
import type { BriefReport } from './VisitSources';

type Result = VaultRecord['biomarkers_json'][number];
export type Source = {
  text: string;
  revision: number;
  sourceVersion: number;
  sourceLines: (string | null)[];
  evidence: ReturnType<typeof locateValues>['evidence'];
  permissions: ReturnType<typeof reviewPermissions>;
  reviewedAt: string | null;
  sharing: { memory: boolean; model: boolean };
  extracted: Result[];
  decisions: ResultDecision[];
};
function choice(form: FormData, index: number): ResultDecision {
  const read = (key: string) => String(form.get(key + index) ?? '').trim();
  const action = read('choice');
  if (action === 'confirm' || action === 'exclude') return { index, action };
  if (action !== 'amend') throw new Error('Review every result before saving.');
  const raw = read('value'),
    unit = read('unit'),
    flag = read('flag');
  const issue = reportValueProblem(raw);
  if (issue) throw new Error(issue);
  const numeric = /^[+-]?\d+(?:[.,]\d+)?$/.test(raw);
  // Keep the printed separator and significant digits when a number would change them.
  const value = numeric && String(Number(raw)) === raw ? Number(raw) : raw;
  if (numeric && !unit) throw new Error('Add the unit printed beside the corrected value.');
  if (flag !== 'info' && flag !== 'low' && flag !== 'high' && flag !== 'normal')
    throw new Error('Choose the flag shown on the original.');
  return { index, action, result: { name: read('name'), value, unit, flag } };
}

function Finding({
  value,
  index,
  line,
  reading,
  previous,
}: {
  value: Result;
  index: number;
  line?: string | null;
  reading: Source['evidence'][number];
  previous?: ResultDecision;
}) {
  const [action, select] = useState(previous?.action ?? '');
  const issueId = useId();
  const [problem, explain] = useState<string>();
  const uncertain = !reading || reading.basis === 'uncertain' || reading.clipped;
  const start = previous?.action === 'amend' ? previous.result : value;
  return (
    <fieldset className="form-stack finding">
      <legend>{value.name}</legend>
      <div>
        <small>
          Source text{reading ? ' · Page ' + reading.page + ' · Line ' + reading.line : ''}
        </small>
        <blockquote>
          {line ?? 'Check the full text below. The source line couldn’t be matched.'}
        </blockquote>
      </div>
      <p>
        Extracted · {reading?.token ?? value.value} {reading?.printedUnit ?? value.unit}
      </p>
      {uncertain ? (
        <p>Check this field against your original. Correct it or exclude it before saving.</p>
      ) : (
        <p>
          {reading.basis === 'range'
            ? 'Compared with the printed range ' + reading.mark + ' · ' + value.flag
            : reading.basis === 'printed'
              ? 'Report flag · ' + reading.mark + ' (' + value.flag + ')'
              : 'No flag identified'}
        </p>
      )}
      {previous && (
        <small>
          {previous.action === 'exclude'
            ? 'Previously excluded'
            : previous.action === 'amend'
              ? 'Previously corrected'
              : 'Previously included'}
        </small>
      )}
      <label>
        Decision for {value.name}
        <select
          name={'choice' + index}
          required
          value={action}
          onChange={(e) => {
            explain(undefined);
            select(e.target.value);
          }}
        >
          <option value="">Choose one</option>
          {!uncertain && <option value="confirm">Include as shown</option>}
          <option value="amend">Correct and include</option>
          <option value="exclude">Exclude this result</option>
        </select>
      </label>
      {action === 'amend' && (
        <>
          <label>
            Test name
            <input name={'name' + index} defaultValue={start.name} required maxLength={48} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label>
              Value
              <input
                name={'value' + index}
                defaultValue={start.value}
                required
                maxLength={24}
                aria-invalid={!!problem}
                aria-describedby={problem ? issueId : undefined}
                onChange={(event) => {
                  const message = reportValueProblem(event.currentTarget.value);
                  event.currentTarget.setCustomValidity(message ?? '');
                  explain(message);
                }}
              />
            </label>
            <label>
              Unit
              <input
                name={'unit' + index}
                defaultValue={start.unit}
                required={!!value.unit}
                maxLength={24}
              />
            </label>
          </div>
          {problem && (
            <p className="access-error" id={issueId} role="alert">
              {problem}
            </p>
          )}
          <label>
            Report flag
            <select
              name={'flag' + index}
              defaultValue={
                previous?.action === 'amend' || reading?.basis === 'printed' ? start.flag : 'info'
              }
            >
              <option value="info">No flag</option>
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </label>
        </>
      )}
    </fieldset>
  );
}

type Approval = { decisions: ResultDecision[]; memory: boolean; model: boolean; values: Result[] };
function approved(decisions: ResultDecision[], original: Result[]) {
  return decisions.flatMap((d) =>
    d.action === 'exclude' ? [] : [d.action === 'confirm' ? original[d.index]! : d.result],
  );
}
export function ReportReview({
  data,
  record,
  source,
  prepare,
  reload,
  refresh,
}: {
  data: State;
  record: VaultRecord;
  source: Source;
  prepare: (entry: BriefReport) => void;
  reload: () => void;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [notice, say] = useState('');
  const [saved, setSaved] = useState(source.revision);
  const [changed, stale] = useState(false);
  const [previous, remember] = useState(source.decisions);
  const [editing, edit] = useState(false);
  const [pending, confirm] = useState<Approval>();
  const [permissions, bind] = useState(source.permissions);
  const [sharing, setSharing] = useState(source.sharing);
  const memory = data.consents.find((row) => row.purpose === 'document-memory' && row.enabled);
  const model = data.consents.find((row) => row.purpose === 'document-model' && row.enabled);
  const conflict =
    changed || record.revision > saved || source.sourceVersion !== record.sourceVersion;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || conflict || pending) return;
    const form = new FormData(e.currentTarget);
    report('');
    say('');
    try {
      const decisions = source.extracted.map((_, i) => choice(form, i));
      const values = approved(decisions, source.extracted);
      const approval = {
        decisions,
        memory: !!memory && form.has('memory'),
        model: !!model && form.has('model'),
        values,
      };
      if (!__HERSPACE_DEV__ && (approval.memory || approval.model)) {
        if (!values.length)
          throw new Error('No values to share. Turn off both sharing options to save this review.');
        confirm(approval);
      } else void save(approval);
    } catch (error) {
      report(errorMessage(error));
    }
  }
  async function save(approval: Approval) {
    if (busy || conflict) return;
    pause(true);
    report('');
    say('');
    try {
      if (
        (approval.memory && (!permissions.memory || !memory)) ||
        (approval.model && (!permissions.model || !model))
      )
        throw new ApiFailure(412, 'Review the latest sharing choices before continuing.');
      const response = await api<{
        record: VaultRecord;
        memoryStatus: string;
        permissions: Source['permissions'];
        sharing: Source['sharing'];
      }>(
        'vault/records/' + record.id + '/review',
        {
          sourceVersion: source.sourceVersion,
          decisions: approval.decisions,
          shareWithMemory: approval.memory,
          shareWithModel: approval.model,
          permissions: {
            ...(approval.memory ? { memory: permissions.memory } : {}),
            ...(approval.model ? { model: permissions.model } : {}),
          },
        },
        'POST',
        { 'If-Match': '"' + saved + '"' },
      );
      const actual = response.record;
      if (
        !actual ||
        actual.id !== record.id ||
        actual.sourceVersion !== source.sourceVersion ||
        actual.revision !== saved + 1 ||
        actual.biomarkers_json.length !== approval.values.length ||
        !response.permissions ||
        !response.sharing ||
        approval.values.some((v, i) => {
          const a = actual.biomarkers_json[i];
          return (
            !a || v.name !== a.name || v.value !== a.value || v.unit !== a.unit || v.flag !== a.flag
          );
        })
      )
        throw new ApiFailure(
          412,
          'Couldn’t verify the saved values. Reopen this report before continuing.',
        );
      remember(approval.decisions);
      edit(false);
      bind(response.permissions);
      setSharing(response.sharing);
      setSaved(response.record.revision);
      const included = response.record.biomarkers_json.length;
      say(
        'Review saved. ' +
          included +
          (included === 1 ? ' result included.' : ' results included.') +
          (approval.memory && response.memoryStatus !== 'complete'
            ? ' Memory delivery is unconfirmed.'
            : ''),
      );
      await refresh();
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 412) stale(true);
      report(errorMessage(e));
    } finally {
      confirm(undefined);
      pause(false);
    }
  }
  if (!source.extracted.length)
    return (
      <p>
        No structured results were found. Read the text below and check the original with your
        clinician.
      </p>
    );
  return (
    <form
      className="form-stack"
      onSubmit={submit}
      autoComplete="off"
      onChange={() => {
        say('');
        edit(true);
      }}
    >
      <h3>Review extracted results</h3>
      <small>
        Extraction {source.sourceVersion} · Revision {saved}
      </small>
      {sharing?.model && model && (
        <p>These reviewed values can be used for report questions by {model.recipient}.</p>
      )}
      {sharing?.memory && memory && <p>Memory approved. Check delivery in Sharing choices.</p>}
      <p>
        Check values, units and flags against the original. Changes affect summaries and future
        briefs only.
      </p>
      <fieldset className="form-stack" disabled={busy || conflict || !!pending}>
        {source.extracted.map((value, index) => (
          <Finding
            key={index}
            value={value}
            index={index}
            reading={source.evidence[index] ?? null}
            line={source.sourceLines[index]}
            previous={previous.find((d) => d.index === index)}
          />
        ))}
        <p>
          Included results are available for visit briefs. Manage earlier copies in Account &amp;
          privacy.
        </p>
        <h3>Optional sharing</h3>
        <p>Leave both off to keep results private. Saving replaces earlier sharing choices.</p>
        {memory && permissions.memory && (
          <label key={'memory' + saved} className="agreement">
            <input name="memory" type="checkbox" />
            Send these reviewed results to Pinecone for memory
          </label>
        )}
        {model && permissions.model && (
          <label key={'model' + saved} className="agreement">
            <input name="model" type="checkbox" />
            Allow {model.recipient} to use these reviewed results for report questions
          </label>
        )}
        {((memory && !permissions.memory) || (model && !permissions.model)) && (
          <button className="text-btn" type="button" onClick={reload}>
            Reload to review current permissions
          </button>
        )}
        {!memory && !model && (
          <p className="muted">
            Using these values for memory or assisted replies is off. See Sharing choices for
            details.
          </p>
        )}
        <button className="primary">
          <Check size={17} />
          Save review
        </button>
      </fieldset>
      {pending && !conflict && (
        <div className="flow review-transfer">
          <h3>Check what you’re sharing</h3>
          <ul>
            {pending.values.map((v, i) => (
              <li key={i}>
                {v.name} · {v.value} {v.unit}
                {pending.model && v.flag !== 'info' ? ' · ' + v.flag : ''}
              </li>
            ))}
          </ul>
          {pending.memory && (
            <p>
              {memory?.recipient} receives the included names, values, units and date for memory
              when you confirm.
            </p>
          )}
          {pending.model && (
            <p>
              {model?.recipient} may receive these names, values, units and flags when you ask about
              reports.
            </p>
          )}
          <p>Excluded fields and the original stay out of these requests.</p>
          <button
            className="primary"
            type="button"
            disabled={busy}
            onClick={() => void save(pending)}
          >
            Confirm sharing and save
          </button>
          <button
            className="secondary"
            type="button"
            disabled={busy}
            onClick={() => confirm(undefined)}
          >
            Edit choices
          </button>
        </div>
      )}
      {busy && (
        <p role="status">
          <LoadingText>Saving your review</LoadingText>
        </p>
      )}
      {notice && (
        <p className="access-note" role="status">
          {notice}
        </p>
      )}
      {!conflict &&
        !editing &&
        !pending &&
        previous.some((decision) => decision.action !== 'exclude') && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              prepare({
                date: record.recorded_date,
                report: { id: record.id, revision: saved, version: source.sourceVersion },
              })
            }
          >
            Choose results for a visit brief
          </button>
        )}
      {error && (
        <p role="alert" className="access-error">
          {error}
        </p>
      )}
      {conflict && (
        <>
          <p>This report changed. Reopen it to review the latest source.</p>
          <button className="secondary" type="button" onClick={reload}>
            Reload report
          </button>
        </>
      )}
    </form>
  );
}
