import { LoadingText } from './LoadingText';
import { useLog } from '../native/drafts';
import { useState, type FormEvent } from 'react';
import { PencilLine, Plus, Sprout } from 'lucide-react';
import { useApi, shortDate, type State, type Profile, errorMessage } from '../api';
import { Sheet } from './Sheet';
import { Blossom, Sprig } from './Botanical';

type Props = { data: State; refresh: () => Promise<void> };
interface Editor extends Props {
  close: () => void;
  pregnancyDates?: boolean;
}
export function ProfileSettings({ data, refresh, close, pregnancyDates = false }: Editor) {
  const api = useApi();
  const { profile } = data;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const eligible = data.trackingStatus === 'cycle' || data.trackingStatus === 'wellbeing';
  const [original] = useState({
    status: data.trackingStatus,
    hold: profile.cycle_hold,
    episode: data.episode?.id,
  });
  const stale =
    original.status !== data.trackingStatus ||
    original.hold !== profile.cycle_hold ||
    original.episode !== data.episode?.id;
  const [goal, chooseGoal] = useState<'cycle' | 'wellbeing'>(
    data.trackingStatus === 'wellbeing' ? 'wellbeing' : 'cycle',
  );
  const [resume, confirmResume] = useState(false);
  const [kind, setKind] = useState<'due_date' | 'lmp_date'>(
    profile.due_date ? 'due_date' : 'lmp_date',
  );
  const date =
    kind === 'due_date'
      ? (profile.due_date ?? data.pregnancy?.estimatedDueDate)
      : (profile.lmp_date ?? profile.last_period_start);
  const dates = kind === 'due_date' ? 'Estimated due date' : 'First day of last period';
  const zones = Intl.supportedValuesOf('timeZone');
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const value = (key: string) => String(form.get(key) ?? '');
    if (stale) return;
    const enable = eligible && goal === 'cycle' && (!profile.cycle_hold || resume);
    const patch: Partial<Profile> & { resume_estimates?: string } = pregnancyDates
      ? {
          mode: 'pregnancy',
          lmp_date: kind === 'lmp_date' ? value('date') : null,
          due_date: kind === 'due_date' ? value('date') : null,
        }
      : {
          ...(value('name').trim() ? { display_name: value('name') } : {}),
          timezone: value('timezone'),
          ...(eligible && (goal !== original.status || (goal === 'cycle' && resume))
            ? { tracking_preference: goal }
            : {}),
          ...(enable && profile.cycle_hold ? { resume_estimates: profile.cycle_hold } : {}),
          ...(enable
            ? {
                average_cycle_length: Number(value('length')),
                average_period_length: Number(value('period')),
              }
            : {}),
          quiet_hours_start: value('start'),
          quiet_hours_end: value('end'),
        };
    setSaving(true);
    setError('');
    try {
      await api('profile', patch, 'PATCH');
      await refresh();
      close();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Sheet title={pregnancyDates ? 'Pregnancy dates' : 'Your preferences'} onClose={close}>
      <form className="form-stack" onSubmit={save}>
        {pregnancyDates ? (
          <>
            <p>Use the due date from your care team or estimate it from your last period.</p>
            <fieldset>
              <legend>Calculate from</legend>
              <div className="chips">
                {(['lmp_date', 'due_date'] as const).map((field) => (
                  <label key={field}>
                    <input
                      type="radio"

                      name="kind"
                      checked={kind === field}
                      onChange={() => setKind(field)}
                    />
                    <span>{field === 'lmp_date' ? 'Last period' : 'Due date'}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <label>
              {dates}
              <input
                key={kind}
                required
                type="date"
                name="date"
                defaultValue={date ?? ''}
                max={kind === 'lmp_date' ? data.date : undefined}
              />
            </label>
            <p className="muted">Dates are estimates. Confirm them with your care team.</p>
          </>
        ) : (
          <>
            <label>
              First name
              <input
                name="name"
                required={!!profile.display_name}
                defaultValue={profile.display_name}
                maxLength={64}
              />
            </label>
            <label>
              Time zone
              <select name="timezone" defaultValue={profile.timezone}>
                {[...new Set([profile.timezone, 'UTC', ...zones])].map((zone) => (
                  <option key={zone}>{zone}</option>
                ))}
              </select>
            </label>
            {eligible && (
              <label>
                Tracking preference
                <select
                  value={goal}
                  onChange={(e) => {
                    chooseGoal(e.target.value === 'cycle' ? 'cycle' : 'wellbeing');
                    confirmResume(false);
                  }}
                >
                  <option value="wellbeing">Everyday wellbeing</option>
                  <option value="cycle">My cycle</option>
                </select>
                <small>
                  {goal === 'wellbeing'
                    ? 'Estimates and period reminders stay off. History stays saved.'
                    : 'Your period dates guide estimates and reminders.'}
                </small>
              </label>
            )}
            {eligible && goal === 'cycle' && profile.cycle_hold && (
              <label className="recent-check">
                <input
                  type="checkbox"
                  checked={resume}
                  onChange={(e) => confirmResume(e.target.checked)}
                  required={original.status === 'wellbeing'}
                />
                Resume cycle estimates and any enabled period reminders
              </label>
            )}
            {eligible && goal === 'cycle' && (!profile.cycle_hold || resume) && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label>
                    Cycle length (days)
                    <input
                      required
                      name="length"
                      type="number"
                      min="21"
                      max="45"
                      defaultValue={profile.average_cycle_length}
                    />
                  </label>
                  <label>
                    Period length (days)
                    <input
                      required
                      name="period"
                      type="number"
                      min="1"
                      max="14"
                      defaultValue={profile.average_period_length}
                    />
                  </label>
                </div>
                <p className="muted">Logged period dates take priority.</p>
              </>
            )}
            {stale && <p role="alert">Tracking changed. Reopen preferences to review.</p>}
            <fieldset>
              <legend>Quiet hours</legend>
              <div className="grid grid-cols-2 gap-3">
                <label>
                  From
                  <input
                    type="time"
                    name="start"
                    required
                    defaultValue={profile.quiet_hours_start}
                  />
                </label>
                <label>
                  Until
                  <input type="time" name="end" required defaultValue={profile.quiet_hours_end} />
                </label>
              </div>
            </fieldset>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={saving || stale}>
          {saving ? (
            <LoadingText>Saving</LoadingText>
          ) : pregnancyDates ? (
            'Save pregnancy dates'
          ) : (
            'Save preferences'
          )}
        </button>
      </form>
    </Sheet>
  );
}

export function ModeSettings({ data, refresh }: Props) {
  const api = useApi();
  const saveLog = useLog(data);
  const { profile, pregnancy } = data;
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function switchMode(mode: Profile['mode']) {
    if (profile.mode === mode) return;
    const date = profile.lmp_date ?? profile.last_period_start;
    if (
      mode === 'pregnancy' &&
      !profile.due_date &&
      (!date || Date.parse(data.date) - Date.parse(date) > 300 * 86400000)
    ) {
      setEditing(true);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await api('profile', { mode }, 'PATCH');
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
      if (mode === 'pregnancy') setEditing(true);
    } finally {
      setSaving(false);
    }
  }
  async function kick() {
    setSaving(true);
    setError('');
    try {
      const confirmed = await saveLog({ fetal_kicks: 1 });
      if (confirmed) await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="mode-settings" aria-label="Tracking mode">
      <div className="segments">
        <button aria-pressed={!pregnancy} disabled={saving} onClick={() => switchMode('cycle')}>
          <Blossom />
          Cycle Mode
        </button>
        <button
          aria-pressed={!!pregnancy}
          disabled={saving}
          onClick={() => switchMode('pregnancy')}
        >
          <Sprout size={18} />
          Pregnancy Mode
        </button>
      </div>
      {pregnancy && (
        <div className="milestone">
          <div className="milestone-title">
            <p className="eyebrow">Trimester {pregnancy.trimester}</p>
            <h2>
              Week {pregnancy.gestationalWeeks} · Day {pregnancy.remainderDays}
            </h2>
            <p>{pregnancy.milestone?.size}</p>
            <Sprig />
          </div>
          <p>{pregnancy.milestone?.bodyChanges}</p>
          <div className="section-head">
            <span>Due {shortDate(pregnancy.estimatedDueDate, true)}</span>
            <button className="text-btn" onClick={() => setEditing(true)}>
              <PencilLine size={15} />
              Edit dates
            </button>
          </div>
          <div className="section-head kicks">
            <span aria-live="polite">
              <strong>{data.kicksToday}</strong> {data.kicksToday === 1 ? 'kick' : 'kicks'} today
            </span>
            <button
              className="text-btn"
              disabled={saving}
              onClick={(event) => {
                if (event.detail < 2) void kick();
              }}
            >
              <Plus size={17} />
              Log a kick
            </button>
          </div>
          <p className="muted">
            If movements slow, stop or change, contact your maternity team immediately. Don’t wait
            for a count.
          </p>
          <details>
            <summary>For your next visit</summary>
            <p>{pregnancy.milestone?.question}</p>
          </details>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {editing && (
        <ProfileSettings
          data={data}
          refresh={refresh}
          close={() => {
            setEditing(false);
            setError('');
          }}
          pregnancyDates
        />
      )}
    </section>
  );
}
