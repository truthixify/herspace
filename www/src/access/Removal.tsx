import { PendingEntries } from '../native/PendingEntries';
import { useState, type FormEvent, useEffect } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import type { HistoryItem, history } from '../../../src/server/history';
import type { RemovalStatus } from '../../../src/access/removals';
import { ApiFailure, errorMessage, shortDate, useApi, type State } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { proofFor } from './verification';
import { CopiesList } from './Export';
import { ReceiptChecker, type CloseAccount, Reference } from './RemovalReceipt';

export const entryLabels = {
  period: 'Period',
  log: 'Check-in',
  care: 'Care session',
  report: 'Report',
  conversation: 'Conversation',
  movement: 'Movement',
};
export function entryLabel({ kind, value }: HistoryItem) {
  if ('filename' in value) return value.filename;
  if ('start_date' in value)
    return value.flow_intensity + ' flow' + (value.notes ? ' · ' + value.notes : '');
  if ('free_text' in value) {
    return (
      value.free_text ||
      [
        value.mood,
        ...value.symptoms_json.map((s) => s.replaceAll('_', ' ')),
        value.pain_level != null ? 'pain ' + value.pain_level + '/10' : '',
        value.fetal_kicks != null ? value.fetal_kicks + ' movements' : '',
      ]
        .filter(Boolean)
        .join(' · ') ||
      entryLabels[kind]
    );
  }
  return 'transcript' in value ? value.transcript : value.activity_title;
}
export function DeleteEntry({
  entry,
  cancel,
  removed,
}: {
  entry: HistoryItem;
  cancel: () => void;
  removed: (receipt?: RemovalStatus) => void;
}) {
  const api = useApi();
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [cleanup, authorize] = useState(false);
  async function remove() {
    if (busy) return;
    pause(true);
    report('');
    try {
      const result = await api<{ removed: boolean; removal?: RemovalStatus }>(
        'history/' + entry.kind + '/' + encodeURIComponent(entry.id),
        { confirm: true, cleanup },
        'DELETE',
        { 'If-Match': '"' + entry.revision + '"' },
      );
      if (!result.removed) throw new Error('Check this entry in your history before trying again.');
      removed(result.removal);
    } catch (e) {
      report(
        e instanceof ApiFailure && e.status === 412
          ? 'This entry changed. Cancel to review the latest version.'
          : errorMessage(e),
      );
    } finally {
      pause(false);
    }
  }
  return (
    <div className="form-stack">
      <h3>Remove this entry?</h3>
      <div className="access-note">
        <strong>
          {entryLabels[entry.kind]} · {shortDate(entry.localDate, true)}
        </strong>
        <p>{entryLabel(entry)}</p>
      </div>
      <p>
        This removes the entry and its corrections from your history across devices. Affected visit
        briefs may need replacing. Offline devices update on reconnect. You can’t undo this.
      </p>
      <p>
        Box originals, already shared files and downloads remain. Delete them separately. Recovery
        copies are targeted to expire within 30 days.
      </p>
      {api.owner && (
        <label className="agreement">
          <input type="checkbox" checked={cleanup} onChange={(e) => authorize(e.target.checked)} />
          Also request memory cleanup by record ID
        </label>
      )}
      {error && (
        <p role="alert" className="access-error">
          {error}
        </p>
      )}
      <button className="secondary" onClick={cancel} disabled={busy}>
        Cancel
      </button>
      <button className="text-btn remove-action" disabled={busy} onClick={remove}>
        Confirm entry removal
      </button>
    </div>
  );
}
export function EntryList({ reload, done }: { reload: () => Promise<void>; done: () => void }) {
  const api = useApi();
  const [page, set] = useState<ReturnType<typeof history>>();
  const [cursor, move] = useState('');
  const [entry, choose] = useState<HistoryItem>();
  const [receipt, show] = useState<RemovalStatus>();
  const [error, report] = useState('');
  const [attempt, reloadPage] = useState(0);
  useEffect(() => {
    if (entry || receipt) return;
    let current = true;
    set(undefined);
    report('');
    api<ReturnType<typeof history>>(
      'history?limit=12' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    )
      .then((result) => {
        if (current) set(result);
      })
      .catch((e) => {
        if (current) report(errorMessage(e));
      });
    return () => {
      current = false;
    };
  }, [cursor, attempt, api, entry, receipt]);
  if (receipt) return <ReceiptChecker initial={{ reference: receipt.id, receipt }} done={done} />;
  if (entry)
    return (
      <DeleteEntry
        entry={entry}
        cancel={() => choose(undefined)}
        removed={(result) => {
          void reload();
          show(result);
          if (!result) done();
        }}
      />
    );
  return (
    <div className="form-stack">
      <h3>Remove an entry</h3>
      <p>Choose one entry to review before removing it.</p>
      {error ? (
        <>
          <p role="alert">{error}</p>
          <button className="secondary" onClick={() => reloadPage((n) => n + 1)}>
            Try again
          </button>
        </>
      ) : !page ? (
        <p role="status">Checking history…</p>
      ) : !page.items.length ? (
        <p>No entries here.</p>
      ) : (
        <div className="rights-menu">
          {page.items.map((item) => (
            <button key={item.id} onClick={() => choose(item)}>
              <span>
                {entryLabels[item.kind]} · {shortDate(item.localDate, true)}
                <small>{entryLabel(item).slice(0, 90)}</small>
              </span>
              <ChevronRight size={17} />
            </button>
          ))}
        </div>
      )}
      {page?.nextCursor && (
        <button className="secondary" onClick={() => move(page.nextCursor!)}>
          Older entries
        </button>
      )}
      {cursor && (
        <button className="text-btn" onClick={() => move('')}>
          Newest entries
        </button>
      )}
    </div>
  );
}

export function Removal({
  data,
  devices,
  closeAccount,
  done,
  draft,
  reload,
}: {
  data: State;
  devices?: number;
  closeAccount?: CloseAccount;
  done: () => void;
  draft: boolean;
  reload: () => Promise<void>;
}) {
  const api = useApi();
  const [identity, select] = useState<Identity | ''>('');
  const [operationId] = useState(() => crypto.randomUUID());
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [receipt, show] = useState<RemovalStatus>();
  const [cleanup, authorize] = useState(false);
  const [checked, confirm] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!identity || !checked || busy) return;
    pause(true);
    report('');
    try {
      if (closeAccount) {
        await closeAccount(operationId, identity, cleanup);
        return;
      }
      show(
        await api<RemovalStatus>(
          'removals',
          { operationId, confirm: true, destination: 'memory' },
          'POST',
          { ...(await proofFor(identity)), 'Idempotency-Key': operationId },
        ),
      );
      await reload();
    } catch (e) {
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  if (receipt) return <ReceiptChecker initial={{ reference: receipt.id, receipt }} done={done} />;
  return (
    <form className="form-stack" onSubmit={submit}>
      {closeAccount ? (
        <>
          <h3>Close my account</h3>
          <p>
            This permanently ends access on all paired devices
            {devices !== undefined ? ' (' + devices + ')' : ''}. Reminders and syncing stop. Offline
            phones can clear data only after reconnecting. Unsynced entries may be lost.
          </p>
          <PendingEntries exit />
          {draft && <p className="access-error">You have an unsaved check-in on this device.</p>}
          <p>
            We aim to remove active records within 24 hours and expire backups within 30 days. Keep
            the receipt to check progress. You can export a copy before closing.
          </p>
          <details>
            <summary>Check Box files and downloads</summary>
            <CopiesList data={data} />
          </details>
          <p>
            Box files and downloads remain yours to remove. Other providers follow their retention
            terms.
          </p>
        </>
      ) : (
        <>
          <h3>Remove past memory copies</h3>
          <p>
            Request removal of all previously indexed entries and reviewed results by record ID.
            Your original entries, Box files and other sharing choices stay as they are. Keep the
            receipt to check progress.
          </p>
        </>
      )}
      <fieldset className="form-stack" disabled={busy}>
        {closeAccount && (
          <label className="agreement">
            <input
              type="checkbox"
              checked={cleanup}
              onChange={(e) => authorize(e.target.checked)}
            />
            Also request memory cleanup by record ID
          </label>
        )}
        <label className="agreement">
          <input
            type="checkbox"
            required
            checked={checked}
            onChange={(e) => confirm(e.target.checked)}
          />
          {closeAccount
            ? 'I understand that closing is permanent'
            : 'I authorize removal of these memory copies'}
        </label>
        {__HERSPACE_DEV__ && <IdentityPicker value={identity} change={select} />}
        {error && (
          <>
            <p role="alert" className="access-error">
              {error}
            </p>
            <Reference value={operationId} kind="Request ID" />
          </>
        )}
        <button className="secondary" type="button" onClick={done}>
          <ArrowLeft size={16} />
          Cancel
        </button>
        <button className="text-btn remove-action" disabled={!identity || !checked}>
          {closeAccount ? 'Verify and close account' : 'Verify and remove copies'}
        </button>
      </fieldset>
    </form>
  );
}
