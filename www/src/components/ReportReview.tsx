import { useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import type { ResultDecision } from '../../../src/vault/review';
import { ApiFailure, errorMessage, useApi, type State } from '../api';
import type { VaultRecord } from './RecordViewer';

type Result = VaultRecord['biomarkers_json'][number];
export type Source = {
  text: string;
  revision: number;
  sourceVersion: number;
  sourceLines: (string | null)[];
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
  const value = /^[+-]?\d+(?:[.,]\d+)?$/.test(raw) ? Number(raw.replace(',', '.')) : raw;
  if (typeof value === 'number' && !unit)
    throw new Error('Add the unit printed beside the corrected value.');
  if (flag !== 'info' && flag !== 'low' && flag !== 'high' && flag !== 'normal')
    throw new Error('Choose the flag shown on the original.');
  return { index, action, result: { name: read('name'), value, unit, flag } };
}

function Finding({
  value,
  index,
  line,
  previous,
}: {
  value: Result;
  index: number;
  line?: string | null;
  previous?: ResultDecision;
}) {
  const [action, select] = useState(previous?.action ?? '');
  const start = previous?.action === 'amend' ? previous.result : value;
  return (
    <fieldset className="form-stack finding">
      <legend>{value.name}</legend>
      <div>
        <small>Source text</small>
        <blockquote>
          {line ?? 'Check the full text below. The source line couldn’t be matched.'}
        </blockquote>
      </div>
      <p>
        Extracted · {value.value} {value.unit}
        {value.flag === 'info' ? '' : ' · ' + value.flag}
      </p>
      <label>
        Decision for {value.name}
        <select
          name={'choice' + index}
          required
          value={action}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">Choose one</option>
          <option value="confirm">Include as shown</option>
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
              <input name={'value' + index} defaultValue={start.value} required maxLength={24} />
            </label>
            <label>
              Unit
              <input name={'unit' + index} defaultValue={start.unit} maxLength={24} />
            </label>
          </div>
          <label>
            Report flag
            <select name={'flag' + index} defaultValue={start.flag}>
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

export function ReportReview({
  data,
  record,
  source,
  reload,
  refresh,
}: {
  data: State;
  record: VaultRecord;
  source: Source;
  reload: () => void;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [notice, say] = useState('');
  const [saved, setSaved] = useState(source.revision);
  const [changed, stale] = useState(false);
  const memory = data.consents.some((row) => row.purpose === 'document-memory' && row.enabled);
  const model = data.consents.find((row) => row.purpose === 'document-model' && row.enabled);
  const conflict = changed || record.revision > saved;
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || conflict) return;
    const form = new FormData(e.currentTarget);
    pause(true);
    report('');
    say('');
    try {
      const decisions = source.extracted.map((_, i) => choice(form, i));
      const response = await api<{ record: VaultRecord; memoryStatus: string }>(
        'vault/records/' + record.id + '/review',
        {
          sourceVersion: source.sourceVersion,
          decisions,
          shareWithMemory: memory && form.has('memory'),
          shareWithModel: !!model && form.has('model'),
        },
        'POST',
        { 'If-Match': '"' + saved + '"' },
      );
      setSaved(response.record.revision);
      const included = response.record.biomarkers_json.length;
      say(
        'Review saved. ' +
          included +
          (included === 1 ? ' result included.' : ' results included.') +
          (response.memoryStatus !== 'off' && response.memoryStatus !== 'complete'
            ? ' Memory delivery is unconfirmed.'
            : ''),
      );
      await refresh();
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 412) stale(true);
      report(errorMessage(e));
    } finally {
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
    <form className="form-stack" onSubmit={submit} autoComplete="off" onChange={() => say('')}>
      <h3>Review extracted results</h3>
      <p>
        Compare each value, unit and flag with your original. A correction changes your summary and
        future briefs. The original stays intact.
      </p>
      <fieldset className="form-stack" disabled={busy || conflict}>
        {source.extracted.map((value, index) => (
          <Finding
            key={index}
            value={value}
            index={index}
            line={source.sourceLines[index]}
            previous={source.decisions.find((d) => d.index === index)}
          />
        ))}
        <p>
          Included values go into local visit preparation. Each review replaces earlier choices for
          this report. You control any existing shared copies in Account &amp; privacy.
        </p>
        {memory && (
          <label className="agreement">
            <input name="memory" type="checkbox" />
            Send these reviewed results to Pinecone for memory
          </label>
        )}
        {model && (
          <label className="agreement">
            <input name="model" type="checkbox" />
            Allow {model.recipient} to use these reviewed results for report questions
          </label>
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
      {notice && (
        <p className="access-note" role="status">
          {notice}
        </p>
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
