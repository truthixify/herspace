import { useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowRight,
  ArrowUp,
  BadgeCheck,
  CalendarDays,
  ChevronRight,
  ClipboardList,
  Download,
  Heart,
  NotebookPen,
  Play,
  Plus,
  RotateCcw,
  Waves,
} from 'lucide-react';
import { z } from 'zod';
import { calculateCycle } from '../../src/domain/cycle';
import { calculatePregnancy } from '../../src/domain/pregnancy';
import { addDays, localTime } from '../../src/domain/dates';
import {
  evaluateClinicalSafety,
  sanitizeCompanionReply,
  urgentHelp,
} from '../../src/domain/safety';
import { questions } from '../../src/domain/visits';
import { Mark } from '../src/components/Botanical';
import { Herbarium } from '../src/site/Herbarium';
import { Dialog } from './Dialog';

const day = localTime(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC').date;
const dateLabel = (date: string, year = false) =>
  new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: year ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
type Mode = 'cycle' | 'pregnancy';
type Panel =
  'film' | 'reset' | 'check' | 'brief' | 'preview' | 'tracking' | 'record' | 'help' | null;
const entry = z.object({
  date: z.iso.date(),
  symptom: z.string().max(60),
  care: z.string().max(80),
  helped: z.boolean(),
});
type Entry = z.infer<typeof entry>;
const section = z.object({
  logs: z.array(entry).max(20),
  question: z.string().max(180),
  withDay: z.boolean(),
  withCare: z.boolean(),
  withLog: z.boolean(),
  movement: z.number().int().min(0).max(1000),
});
const stored = z.object({
  cycle: section,
  pregnancy: section,
  mode: z.enum(['cycle', 'pregnancy']),
  start: z.iso.date(),
  due: z.iso.date(),
});
type State = z.infer<typeof stored>;
function seed(): State {
  const sample = { question: '', withDay: true, withCare: true, withLog: true, movement: 0 };
  return {
    mode: 'cycle',
    start: addDays(day, -2),
    due: addDays(day, 151),
    cycle: {
      ...sample,
      logs: [
        { date: addDays(day, -1), symptom: 'Cramps', care: 'One minute to breathe', helped: true },
        { date: addDays(day, -2), symptom: 'Low energy', care: 'A quiet break', helped: false },
      ],
    },
    pregnancy: {
      ...sample,
      logs: [{ date: addDays(day, -3), symptom: 'Tiredness', care: 'A quiet break', helped: true }],
    },
  };
}
const storageKey = 'herspace:sample:v1:' + day;
function load() {
  try {
    return stored.parse(JSON.parse(sessionStorage.getItem(storageKey) ?? ''));
  } catch {
    return seed();
  }
}
const example = 'What helped last time?';
type Reply = { message: string; reply: string; record?: Entry; urgent: boolean };
function App() {
  const [state, set] = useState(load);
  const [panel, open] = useState<Panel>(null);
  const [symptom, select] = useState('');
  const [care, choose] = useState('');
  const [helped, rate] = useState(false);
  const [message, write] = useState('');
  const [thread, chat] = useState<Reply[]>([]);
  const [date, pick] = useState('');
  const [view, show] = useState<Entry>();
  const [limited, limit] = useState(false);
  const [status, say] = useState('');
  const conversation = useRef<HTMLDivElement>(null);
  const { mode } = state;
  const pregnant = mode === 'pregnancy';
  const data = state[mode];
  const options = pregnant
    ? ['Tiredness', 'Queasiness', 'Heartburn', 'Restless sleep']
    : ['Cramps', 'Bloating', 'Low energy', 'Headache'];
  const activities = pregnant
    ? ['A quiet break', 'One minute to breathe', 'Stretching']
    : ['One minute to breathe', 'A warm wrap', 'A quiet break'];
  const cycle = pregnant
    ? null
    : calculateCycle(
        {
          id: 'example',
          display_name: 'Maya',
          mode: 'cycle',
          timezone: 'UTC',
          average_cycle_length: 28,
          average_period_length: 5,
          last_period_start: state.start,
          lmp_date: null,
          due_date: null,
          voice_enabled: 0,
          quiet_hours_start: '22:00',
          quiet_hours_end: '07:00',
          created_at: day + 'T00:00:00Z',
          updated_at: day + 'T00:00:00Z',
        },
        [],
        day,
      );
  const pregnancy = pregnant
    ? calculatePregnancy({ lmp_date: null, due_date: state.due }, day)
    : null;
  const label = pregnancy
    ? 'Week ' + pregnancy.gestationalWeeks + ' · Trimester ' + pregnancy.trimester
    : 'Cycle day ' + cycle?.cycleDay;
  const estimate = pregnancy
    ? 'Estimated due date ' + dateLabel(state.due, true)
    : 'Next period estimated ' + dateLabel(cycle!.nextPeriodDate);
  const recent = data.logs[0],
    last = data.logs.find((e) => e.helped);
  const prompt = pregnant
    ? 'What should I bring to my next visit?'
    : 'What should I track between periods?';
  const report = [
    data.withDay && label + ' · ' + estimate,
    data.withLog && recent && dateLabel(recent.date) + ' · ' + recent.symptom,
    data.withCare &&
      last &&
      dateLabel(last.date) + ' · ' + last.care + ' helped with ' + last.symptom.toLowerCase() + '.',
    data.question.trim() && 'My question · ' + data.question.trim(),
  ].filter((v): v is string => !!v);
  const validQuestion = !data.question || questions.safeParse([data.question]).success;
  const questionSafety = evaluateClinicalSafety({ mode, text: data.question });
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      limit(true);
    }
  }, [state]);
  useEffect(() => {
    const el = conversation.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread]);
  function close() {
    open(null);
  }
  function patch(value: Partial<typeof data>) {
    set({ ...state, [mode]: { ...data, ...value } });
  }
  function clear() {
    set(seed());
    chat([]);
    write('');
    say('Sample reset.');
    show(undefined);
    close();
  }
  function switchMode(next: Mode) {
    if (next === mode) return;
    set({ ...state, mode: next });
    chat([]);
    write('');
    show(undefined);
    say('');
  }
  function checkIn() {
    select(options[0]!);
    choose(activities[0]!);
    rate(false);
    open('check');
  }
  function checkDate() {
    pick(pregnant ? state.due : state.start);
    open('tracking');
  }
  function record(item: Entry) {
    show(item);
    open('record');
  }
  function ask(raw: string) {
    const message = raw.trim();
    if (!message) return;
    const safety = evaluateClinicalSafety({ mode, text: message });
    let reply = '',
      source: Entry | undefined;
    const text = message.toLowerCase();
    if (/help|worked|better|relief|care|cramp|tired|breath/.test(text)) {
      const symptom = options.find((o) => text.includes(o.toLowerCase()));
      source = data.logs.find((e) => e.helped && (!symptom || e.symptom === symptom));
      reply = source
        ? 'On ' +
          dateLabel(source.date) +
          ', you marked “' +
          source.care +
          '” helpful for ' +
          source.symptom.toLowerCase() +
          '.'
        : 'No matching care entry was marked helpful. You can add one in a check-in.';
    } else if (/visit|appointment|brief|question/.test(text)) {
      reply = data.question.trim()
        ? 'Your saved question is in your visit brief. You can review it before downloading.'
        : 'Open Visit brief to add a question or choose which entries to bring.';
    } else if (/log|symptom|entry|check.in|recent|latest/.test(text)) {
      source = recent;
      reply = recent
        ? 'Your latest check-in was ' +
          dateLabel(recent.date) +
          ' for ' +
          recent.symptom.toLowerCase() +
          '.'
        : 'Add a check-in to get started.';
    } else if (/date|period|cycle|pregnan|week|due|trimester/.test(text)) {
      reply = label + '. ' + estimate + '.';
    } else {
      reply =
        'I can look up this sample journal. Ask what helped, what you logged or when your next date is.';
    }
    const urgent = safety.level === 'urgent';
    chat((old) => [
      ...old.slice(-5),
      {
        message,
        reply: sanitizeCompanionReply(reply, safety),
        record: urgent ? undefined : source,
        urgent,
      },
    ]);
    write('');
  }
  function download() {
    const body = ['HerSpace · Sample visit brief', dateLabel(day, true), '', ...report].join(
      '\n\n',
    );
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'HerSpace-sample-brief.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const settings = [
    ['withDay', label + ' · ' + estimate],
    ['withLog', recent ? recent.symptom + ' · ' + dateLabel(recent.date) : ''],
    ['withCare', last ? 'Helped · ' + last.care : ''],
  ] as const;
  return (
    <>
      <header className="top">
        <div className="width">
          <div className="brand">
            <Mark />
            HerSpace
          </div>
          <span className="tag">Interactive demo</span>
          <div className="right">
            <button
              className="quiet"
              aria-label="Reset demo"
              title="Reset demo"
              onClick={() => open('reset')}
            >
              <RotateCcw />
              <span>Reset</span>
            </button>
            <button className="watch" onClick={() => open('film')}>
              <Play fill="currentColor" />
              Watch demo <small>3:22</small>
            </button>
          </div>
        </div>
      </header>
      <main className="width">
        <section className="welcome">
          <div>
            <p className="date">
              {new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
                timeZone: 'UTC',
              })}
            </p>
            <h1>
              Today with <em>Maya</em>
            </h1>
          </div>
          <nav aria-label="Choose a sample journal">
            <button aria-pressed={!pregnant} onClick={() => switchMode('cycle')}>
              Period tracking
            </button>
            <button aria-pressed={pregnant} onClick={() => switchMode('pregnancy')}>
              Pregnancy
            </button>
          </nav>
        </section>
        <div className="spread">
          <div className="journal">
            <section className="rhythm">
              <div className="dial">
                <Herbarium />
                <div className="center">
                  <span>{pregnant ? 'Pregnancy' : 'Cycle day'}</span>
                  <strong>
                    {pregnancy ? 'Week ' + pregnancy.gestationalWeeks : cycle?.cycleDay}
                  </strong>
                  <span>
                    {pregnancy
                      ? 'Trimester ' + pregnancy.trimester
                      : cycle!.cycleDay <= cycle!.periodLength
                        ? 'Period'
                        : 'Period logged'}
                  </span>
                </div>
              </div>
              <div className="rhythmActions">
                <button className="estimate" onClick={checkDate}>
                  <CalendarDays />
                  {estimate}
                  <ChevronRight />
                </button>
                <button className="primary" onClick={checkIn}>
                  <Plus />
                  Log a check-in
                </button>
                {pregnant && (
                  <div className="movement">
                    <span>
                      <Waves />
                      Movements today · {data.movement}
                    </span>
                    <button
                      disabled={data.movement >= 1000}
                      onClick={() => patch({ movement: data.movement + 1 })}
                    >
                      Log movement
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
          <section className="companion">
            <h2>
              <span className="symbol">
                <Waves />
              </span>
              Homegirl
            </h2>
            <div className="history" ref={conversation} aria-live="polite">
              {!thread.length ? (
                <div className="first">
                  <p>What would you like to remember?</p>
                  <div className="suggestions">
                    {[
                      example,
                      'What did I log?',
                      pregnant ? 'When am I due?' : 'When is my next period?',
                    ].map((q) => (
                      <button key={q} onClick={() => ask(q)}>
                        {q}
                        <ArrowRight />
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                thread.map((e, i) => (
                  <div key={i} className="exchange">
                    <p className="mine">{e.message}</p>
                    <div className={e.urgent ? 'alert' : 'answer'}>
                      <p>{e.reply}</p>
                      {e.record && (
                        <button className="entry" onClick={() => record(e.record!)}>
                          <Heart />
                          {dateLabel(e.record.date)} · {e.record.symptom}
                          <ChevronRight />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
            <form
              className="compose"
              onSubmit={(e) => {
                e.preventDefault();
                ask(message);
              }}
            >
              <input
                type="text"
                maxLength={220}
                placeholder="Ask Homegirl"
                aria-label="Ask Homegirl"
                autoComplete="off"
                value={message}
                onChange={(e) => write(e.target.value)}
              />
              <button className="primary" disabled={!message.trim()} aria-label="Send question">
                <ArrowUp />
              </button>
            </form>
            <p className="scope">
              Searches sample entries on this device. Use fictional details only.
            </p>
          </section>
        </div>
        <div className="below">
          <button className="strip" onClick={() => (recent ? record(recent) : checkIn())}>
            <span className="symbol">
              <NotebookPen />
            </span>
            <span>
              <strong>Latest check-in</strong>
              <small>
                {recent ? dateLabel(recent.date) + ' · ' + recent.symptom : 'Add a check-in'}
              </small>
            </span>
            <ChevronRight />
          </button>
          <button className="strip" onClick={() => open('brief')}>
            <span className="symbol">
              <ClipboardList />
            </span>
            <span>
              <strong>Visit brief</strong>
              <small>
                {data.question.trim()
                  ? 'Review your question and entries'
                  : 'Choose what to bring to a visit'}
              </small>
            </span>
            <ChevronRight />
          </button>
        </div>
        <footer>
          <span role="status">
            {status ||
              (limited
                ? 'This example clears on refresh.'
                : 'Separate sample journals · Saved in this tab')}
          </span>
          <button onClick={() => open('help')}>About this demo</button>
        </footer>
      </main>
      {panel === 'film' && <Dialog title="HerSpace in action" close={close} film />}
      {panel === 'reset' && (
        <Dialog title="Reset both examples?" close={close}>
          <p>Clear the changes to both sample journals in this tab.</p>
          <div className="buttons">
            <button onClick={close}>Cancel</button>
            <button className="primary" onClick={clear}>
              Reset journals
            </button>
          </div>
        </Dialog>
      )}
      {panel === 'tracking' && (
        <Dialog title={pregnant ? 'Pregnancy tracking' : 'Period tracking'} close={close}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              set({ ...state, [pregnant ? 'due' : 'start']: date });
              chat([]);
              say('Tracking date updated.');
              close();
            }}
          >
            <label>
              {pregnant ? 'Estimated due date' : 'Last period started'}
              <input
                type="date"
                value={date}
                min={pregnant ? day : addDays(day, -27)}
                max={pregnant ? addDays(day, 280) : day}
                required
                onChange={(e) => pick(e.target.value)}
              />
            </label>
            <p>
              {pregnant
                ? 'Try another date to see the week and trimester change.'
                : 'This example uses a 28-day cycle and a five-day period.'}
            </p>
            <button className="primary">Update date</button>
          </form>
        </Dialog>
      )}
      {panel === 'check' && (
        <Dialog title="Check in" close={close}>
          <h3>What did Maya notice?</h3>
          <div className="choices">
            {options.map((o) => (
              <button key={o} aria-pressed={symptom === o} onClick={() => select(o)}>
                {o}
              </button>
            ))}
          </div>
          <h3>What did she try?</h3>
          <div className="choices">
            {activities.map((a) => (
              <button key={a} aria-pressed={care === a} onClick={() => choose(a)}>
                {a}
              </button>
            ))}
          </div>
          <label className="box">
            <input type="checkbox" checked={helped} onChange={(e) => rate(e.target.checked)} />
            This helped
          </label>
          <button
            className="primary"
            onClick={() => {
              patch({ logs: [{ date: day, symptom, care, helped }, ...data.logs].slice(0, 20) });
              chat([]);
              say('Check-in saved.');
              close();
            }}
          >
            Save check-in
          </button>
        </Dialog>
      )}
      {panel === 'record' && view && (
        <Dialog title="Care entry" close={close}>
          <p>
            {dateLabel(view.date, true)} · {view.symptom}
          </p>
          <h3>{view.care}</h3>
          <p className="outcome">
            <BadgeCheck />
            {view.helped ? 'Marked helpful' : 'No rating saved'}
          </p>
          <button className="primary" onClick={() => open('brief')}>
            Prepare visit brief
            <ArrowRight />
          </button>
        </Dialog>
      )}
      {panel === 'brief' && (
        <Dialog title="Visit brief" close={close}>
          <p>Choose which entries to include.</p>
          {settings.map(
            ([field, text]) =>
              text && (
                <label className="box" key={field}>
                  <input
                    type="checkbox"
                    checked={data[field]}
                    onChange={(e) => patch({ [field]: e.target.checked })}
                  />
                  {text}
                </label>
              ),
          )}
          <label className="ask">
            Question for the visit
            <textarea
              maxLength={180}
              rows={3}
              value={data.question}
              placeholder={prompt}
              onChange={(e) => patch({ question: e.target.value })}
            />
          </label>
          {!data.question && (
            <button className="example" onClick={() => patch({ question: prompt })}>
              <Plus />
              Use example question
            </button>
          )}
          {questionSafety.level !== 'normal' && (
            <p className="alert" role="alert">
              {questionSafety.bannerBody || questionSafety.actionAdvice.join(' ')}
            </p>
          )}
          {!validQuestion && <p>Write your question on one line.</p>}
          <button
            className="primary"
            disabled={!report.length || !validQuestion}
            onClick={() => open('preview')}
          >
            Preview brief
            <ArrowRight />
          </button>
        </Dialog>
      )}
      {panel === 'preview' && (
        <Dialog title="Visit brief" close={close}>
          <div className="report">
            <h3>HerSpace · Sample journal</h3>
            {report.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>
          <p>Only these details go into your text file.</p>
          <div className="buttons">
            <button onClick={() => open('brief')}>Edit</button>
            <button className="primary" onClick={download}>
              <Download />
              Download brief
            </button>
          </div>
        </Dialog>
      )}
      {panel === 'help' && (
        <Dialog title="About this demo" close={close}>
          <p>
            Try two separate journals. Homegirl looks up sample entries locally. No account or cloud
            connection is needed.
          </p>
          <p>
            The film shows the app using a Fly Sprite, WorkOS, Deepgram, Pinecone, Gemini and Box.
            Nothing you enter here goes to those services.
          </p>
          <p>This demo cannot assess your health.</p>
          <p>{urgentHelp}</p>
          <button className="primary" onClick={() => open('film')}>
            Watch demo
          </button>
        </Dialog>
      )}
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
