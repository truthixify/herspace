import type { HistoryItem } from '../../../src/server/history';
import { phone } from '../native/runtime';
import {
  evaluateClinicalSafety,
  higherSafety,
  urgentAssessment,
} from '../../../src/domain/safety-rules';
import {
  useLayoutEffect,
  useEffect,
  type ReactNode,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  ArrowUp,
  AudioLines,
  BookOpen,
  ChevronRight,
  FileText,
  Play,
  Square,
  Timer,
  Volume2,
  VolumeX,
} from 'lucide-react';

import { previewSilence } from '../../../src/domain/preview-audio';
import {
  useApi,
  ApiFailure,
  errorMessage,
  interruptedRequest,
  shortDate,
  type Activity,
  type State,
  type Safety,
  type Turn,
} from '../api';
import { VoicePanel } from '../voice/VoicePanel';
import { useVoice } from '../hooks/useVoice';

import { MessageReview, askAgain } from '../components/MessageReview';
import { HelpButton } from '../components/Sheet';
import { Urgent } from '../components/Urgent';
import { VoiceOrb } from '../components/VoiceOrb';
import '../styles/friend.css';

interface Props {
  draft: { text: string; uncertain: string };
  vault: (id?: string) => void;
  history: (entry: HistoryItem | null | 'calendar') => void;
  alert?: ReactNode;
  warn: (safety: Safety) => void;
  checkIn: () => void;
  data: State;
  refresh: () => Promise<void>;
  care: (activity: Activity) => void;
}
type Conversation = State['conversations'][number];

function Assistance({
  value,
  history,
  vault,
}: {
  value: Conversation['assistance'];
  history: Props['history'];
  vault: Props['vault'];
}) {
  if (!value || value.kind === 'preview') return null;
  if (value.kind !== 'assisted') {
    const reason = {
      off: 'Model assistance off',
      blocked: 'Assistance paused',
      invalid: 'Couldn’t verify a model response',
      unavailable: 'Model unavailable',
    }[value.kind];
    return <small className="assistance">Built-in reply · {reason}</small>;
  }
  const provider = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    'google-gemini': 'Google Gemini',
    openrouter: 'OpenRouter',
  }[value.provider];
  return (
    <div className="assistance">
      <small>
        Assisted by {provider}
        {value.downstream ? ' via ' + value.downstream : ''} · {value.model}
      </small>
      {value.selection.focus === 'calendar' && (
        <button type="button" className="text-btn" onClick={() => history('calendar')}>
          Open calendar
        </button>
      )}
      {value.selection.focus === 'records' && (
        <button type="button" className="text-btn" onClick={() => vault()}>
          Open Vault
        </button>
      )}
    </div>
  );
}

function Sources({
  conversation,
  data,
  turn,
  history,
  checkIn,
  vault,
}: {
  conversation: Conversation;
  data: State;
  turn?: Turn;
  history: Props['history'];
  checkIn: Props['checkIn'];
  vault: Props['vault'];
}) {
  const api = useApi();
  const [issue, report] = useState('');
  const [opening, setOpening] = useState(false);
  const memories = conversation.cited_memory_ids_json;
  const records = data.records.filter((r) =>
    conversation.cited_record_ids_json.some((id) => id === r.id),
  );
  const memory =
    turn?.memoryCitations.find((m) => m.kind === 'relief_outcome') ?? turn?.memoryCitations[0];
  const session = data.recentSessions.find((s) => memories.some((id) => id === s.id));
  const date =
    (memories[0] && data.sourceDates[memories[0]]) ?? memory?.recordedDate ?? session?.completed_at;
  const lookup = conversation.lookup;
  if (lookup) {
    const source = lookup.source;
    const route =
      lookup.route === 'memory'
        ? 'Personal memory · Pinecone'
        : lookup.route === 'unavailable'
          ? 'Memory unavailable · Checked History'
          : lookup.route === 'retired'
            ? 'Source no longer in use'
            : lookup.route === 'paused'
              ? 'History search paused'
              : 'Memory off · Checked History';
    const reason =
      lookup.basis === 'helped'
        ? 'You marked it helpful'
        : lookup.basis === 'unhelpful'
          ? 'You marked it unhelpful'
          : lookup.basis === 'unsure'
            ? 'You were unsure'
            : lookup.basis === 'unrated'
              ? 'No rating recorded'
              : 'Matches your check-in';
    const inspect = async () => {
      if (!source || opening) return;
      report('');
      setOpening(true);
      try {
        const entry = await api<HistoryItem>(
          'history/' + source.kind + '/' + encodeURIComponent(source.id),
        );
        if (
          entry.id !== source.id ||
          entry.kind !== source.kind ||
          entry.revision !== source.revision ||
          entry.localDate !== source.date
        ) {
          report('This entry changed. Check History for the current version.');
          return;
        }
        history(entry);
      } catch {
        report('Couldn’t open that entry. Check your connection or browse History.');
      } finally {
        setOpening(false);
      }
    };
    return (
      <div className="sources source-link" role="group" aria-label="History evidence">
        <small>{route}</small>
        {source ? (
          <button
            type="button"
            className="text-btn"
            onClick={() => void inspect()}
            disabled={opening}
          >
            <BookOpen size={16} />
            <span>
              {source.title} · {shortDate(source.date, true)}
              <small>
                {reason} · Revision {source.revision}
              </small>
            </span>
            <ChevronRight size={16} />
          </button>
        ) : (
          <button className="text-btn" type="button" onClick={checkIn}>
            Quick check-in
          </button>
        )}
        {issue && <small role="alert">{issue}</small>}
        {(!source || issue) && (
          <button type="button" className="text-btn" onClick={() => history(null)}>
            Browse History
          </button>
        )}
      </div>
    );
  }
  if (!memories.length && !records.length) return null;
  async function inspectReport(id: string, revision: number) {
    if (opening) return;
    report('');
    setOpening(true);
    try {
      const entry = await api<HistoryItem>('history/report/' + encodeURIComponent(id));
      if (
        entry.id !== id ||
        entry.kind !== 'report' ||
        entry.revision !== revision ||
        entry.reviewStatus !== 'reviewed'
      ) {
        report('The report changed. Open Vault to review the latest version.');
        return;
      }
      const latest = await api<HistoryItem>(
        'history/conversation/' + encodeURIComponent(conversation.id),
      );
      if (
        latest.review?.reportRevision !== revision ||
        latest.revision !== conversation.review?.revision ||
        !('cited_record_ids_json' in latest.value) ||
        !latest.value.cited_record_ids_json.includes(id)
      ) {
        report('This reply changed. Review the current message in History.');
        return;
      }
      vault(id);
    } catch (e) {
      report(errorMessage(e));
    } finally {
      setOpening(false);
    }
  }
  return (
    <div className="sources" role="group" aria-label="Sources">
      {memories.length > 0 && date && (
        <span>
          <BookOpen size={13} />
          Remembered from {shortDate(date, true)} · {session?.activity_title ?? 'Check-in'}
        </span>
      )}
      {records.map((record) =>
        conversation.review?.reportRevision === record.revision && !data.demo ? (
          <button
            className="text-btn"
            type="button"
            key={record.id}
            disabled={opening}
            onClick={() => void inspectReport(record.id, record.revision)}
          >
            <FileText size={16} />
            <span>
              {record.filename} · {shortDate(record.recorded_date, true)} · Revision{' '}
              {record.revision}
            </span>
            <ChevronRight size={16} />
          </button>
        ) : (
          <span key={record.id}>
            <FileText size={13} />
            In your vault · {record.filename} · {shortDate(record.recorded_date, true)}
          </span>
        ),
      )}
      {issue && <small role="alert">{issue}</small>}
    </div>
  );
}

export function FriendScreen({
  draft,
  data,
  refresh,
  care,
  alert,
  warn,
  checkIn,
  history,
  vault,
}: Props) {
  const api = useApi();
  const [text, setText] = useState(draft.text);
  const [error, setError] = useState('');
  const [reviewing, reviewMessage] = useState<Conversation>();
  const [uncertainText, verifyMessage] = useState(draft.uncertain);
  const [pending, setPending] = useState<{
    message: string;
    previous?: string;
    corrected?: boolean;
  }>();
  useLayoutEffect(() => {
    draft.text = text;
    draft.uncertain =
      pending && !pending.corrected && text.trim() === pending.message
        ? pending.message
        : uncertainText;
  }, [draft, text, uncertainText, pending]);
  const [latest, setLatest] = useState<Turn>();
  const [unassessed, setUnassessed] = useState(false);
  const [savingVoice, setSavingVoice] = useState(false);
  const mounted = useRef(true);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const preview = __HERSPACE_DEV__ && data.demo && data.mode === 'preview';
  const voiceAvailable =
    (__HERSPACE_DEV__ && data.demo) ||
    data.consents.some((row) => row.purpose === 'voice' && row.enabled);
  const localCheck =
    __HERSPACE_DEV__ &&
    phone.installed &&
    phone.preview &&
    !voiceAvailable &&
    data.mode === 'preview';
  const [testing, test] = useState(false);
  const canRecord = voiceAvailable || (localCheck && testing);
  const [speakHere, setSpeakHere] = useState(preview);
  const voiceEnabled = voiceAvailable && speakHere && !!data.profile.voice_enabled;
  const sample = data.pregnancy
    ? 'My hips ache. What helped me last time?'
    : 'My lower back cramps are rough today and I’m exhausted.';
  const prompt = data.pregnancy
    ? 'What can I ask at my next visit?'
    : 'What helped my cramps last time?';
  const voice = useVoice(canRecord && !alert, (reason, playback) => {
    setUnassessed(!!reason && !playback);
    setError(reason);
  });
  useEffect(() => {
    if (!voiceEnabled) {
      voice.stopPlayback();
      setLatest(undefined);
      setSpeakHere(false);
    }
  }, [voiceEnabled]);
  useEffect(() => {
    if (!latest) return;
    const saved = data.conversations.find((row) => row.id === latest.id);
    if (
      !pending &&
      (!saved ||
        saved.reply_text !== latest.replyText ||
        saved.review?.revision !== latest.review?.revision ||
        (!saved.audio_available && latest.audioBase64))
    ) {
      voice.stopPlayback();
      setLatest(undefined);
    }
  }, [latest, data.conversations, pending]);
  const speaking = voice.phase === 'speaking';
  const listening = voice.phase === 'listening';
  const recording = listening || voice.phase === 'asking' || voice.phase === 'finishing';
  const occupied = recording || !!voice.clip;
  const last = data.conversations.at(-1);
  const empty = !last && !pending && !alert;
  const blocked = useRef(false);
  useEffect(() => {
    blocked.current = !!alert;
    if (alert || !canRecord) setLatest(undefined);
  }, [!!alert, canRecord]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const box = thread.current;
    if (!box) return;
    if (alert) {
      box.scrollTop = 0;
    } else if (last?.safety_level === 'urgent' && !pending) {
      box.querySelector('article:last-of-type .urgent')?.scrollIntoView({ block: 'center' });
    } else box.scrollTop = box.scrollHeight;
  }, [last?.id, last?.safety_level, pending, latest?.id, !!alert]);

  async function toggleVoice() {
    setSavingVoice(true);
    if (voiceEnabled) {
      setSpeakHere(false);
      setLatest(undefined);
    }
    setError('');
    voice.stopPlayback();
    try {
      await api('profile', { voice_enabled: voiceEnabled ? 0 : 1 }, 'PATCH');
      await refresh();
      if (!voiceEnabled) setSpeakHere(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSavingVoice(false);
    }
  }

  async function send(
    body: string | Blob,
    signal?: AbortSignal,
    correction?: { id: string; revision: number },
  ) {
    if (
      signal?.aborted ||
      pending ||
      document.hidden ||
      (typeof body !== 'string' && !voiceAvailable)
    )
      return;
    const message = typeof body === 'string' ? body.trim() : preview ? sample : 'Voice message';
    if (!message || (typeof body === 'string' && !correction && message === uncertainText)) return;
    const local = evaluateClinicalSafety({
      mode: data.profile.mode,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy,
      text: typeof body === 'string' ? message : undefined,
    });
    warn(local);
    if (alert && local.level !== 'urgent') {
      setError('Read the urgent guidance before continuing the conversation.');
      return;
    }
    setUnassessed(false);
    setLatest(undefined);
    setPending({ message, previous: last?.id, corrected: !!correction });
    setError('');
    voice.stopPlayback();
    const mayPlay = voice.ticket();
    if (voiceEnabled && local.level !== 'urgent') voice.prepareAudio();
    try {
      let turn: Turn;
      if (correction) {
        turn = await askAgain(api, correction.id, correction.revision, message, voiceEnabled);
      } else if (typeof body === 'string') {
        turn = await api<Turn>('companion/chat', {
          text: message,
          minimumLevel: local.level,
          spoken: voiceEnabled,
        });
      } else {
        const form = new FormData();
        const extension = body.type.split(';')[0]?.split('/')[1] ?? 'webm';
        form.set('audio', body, 'message.' + extension);
        if (voiceEnabled) form.set('spoken', '1');
        if (__HERSPACE_DEV__ && preview) form.set('previewTranscript', sample);
        turn = await api<Turn>('companion/voice', form, 'POST', {}, signal);
      }
      if (
        !turn.transcript?.trim() ||
        !turn.replyText?.trim() ||
        !turn.safety?.rulesVersion ||
        !['caution', 'normal', 'urgent'].includes(turn.safety.level)
      ) {
        warn(urgentAssessment('unassessed'));
        if (typeof body === 'string' && !correction) verifyMessage(message);
        throw new Error('No confirmed assessment was received.');
      }
      if (typeof body === 'string' && !correction) {
        setText('');
        verifyMessage('');
      }
      const checked = higherSafety(
        local,
        higherSafety(
          turn.safety,
          evaluateClinicalSafety({
            mode: data.profile.mode,
            currentOrRecentPregnancy: data.currentOrRecentPregnancy,
            text: turn.transcript,
          }),
        ),
      );
      const safety = higherSafety(
        checked,
        evaluateClinicalSafety({
          mode: data.profile.mode,
          currentOrRecentPregnancy: data.currentOrRecentPregnancy,
          text: turn.replyText,
          minimumLevel: turn.safety.level === turn.safetyLevel ? undefined : turn.safetyLevel,
        }),
      );
      warn(safety);
      if (!mounted.current) return;
      const safe = safety.level !== 'urgent' && !blocked.current;
      setLatest(safe && mayPlay() ? turn : undefined);
      if (safe && voiceEnabled && mayPlay() && !turn.audioBase64)
        setError('Spoken reply unavailable. The full text is here.');
      if (
        safety.level !== 'urgent' &&
        !blocked.current &&
        turn.audioBase64 &&
        voiceEnabled &&
        mayPlay()
      )
        void voice.play(turn);
      await refresh();
    } catch (e) {
      if (signal?.aborted) return;
      if (e instanceof ApiFailure && e.urgentAction) warn(urgentAssessment(e.urgentAction));
      setUnassessed(typeof body !== 'string' && !(e instanceof ApiFailure && e.urgentAction));
      if (interruptedRequest(e)) {
        if (typeof body === 'string' && !correction) verifyMessage(message);
        else
          setError(
            errorMessage(e) +
              ' This request may have reached your conversation. Check History before sending again.',
          );
        void refresh();
      } else setError(errorMessage(e));
    } finally {
      setPending(undefined);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void send(text);
  }
  const playback =
    latest?.audioBase64 && voiceAvailable && voiceEnabled && voice.session !== 'paused';
  const busy = !!pending || savingVoice;
  return (
    <div className={'friend-screen' + (empty ? ' introduction' : '')}>
      <div className="section-head friend-head">
        <h1>Friend</h1>
        {!empty && <VoiceOrb analyser={voice.analyser} speaking={speaking} />}
        {voiceAvailable && (
          <button
            className="icon-btn"
            aria-label={voiceEnabled ? 'Mute spoken replies' : 'Enable spoken replies'}
            title={voiceEnabled ? 'Mute spoken replies' : 'Enable spoken replies'}
            onClick={toggleVoice}
            disabled={savingVoice || occupied || (!!pending && !voiceEnabled)}
          >
            {voiceEnabled ? <Volume2 size={21} /> : <VolumeX size={21} />}
          </button>
        )}
      </div>
      <div
        className="thread"
        ref={thread}
        role="log"
        aria-label="Your conversation"
        aria-live="polite"
        tabIndex={0}
      >
        {empty && (
          <div className="friend-welcome">
            <VoiceOrb analyser={voice.analyser} speaking={speaking} />
            <h2>
              {localCheck && testing ? (
                listening ? (
                  'Recording on this phone…'
                ) : (
                  'Microphone check'
                )
              ) : listening ? (
                'I’m listening.'
              ) : (
                <>
                  What’s on your mind
                  {data.profile.display_name ? (
                    <>
                      , <em>{data.profile.display_name}?</em>
                    </>
                  ) : (
                    '?'
                  )}
                </>
              )}
            </h2>
            <p>
              {localCheck && testing
                ? 'Nothing is sent or transcribed. Use a test sound.'
                : voiceAvailable
                  ? 'Talk or type, at your own pace.'
                  : 'Type at your own pace. Voice is off.'}
            </p>
            {!testing && !uncertainText && (
              <button
                className="prompt"
                disabled={busy || occupied}
                onClick={() => {
                  setText(prompt);
                  input.current?.focus();
                }}
              >
                {prompt}
                <ChevronRight size={16} />
              </button>
            )}
          </div>
        )}
        {alert && <article className="turn">{alert}</article>}
        {!alert &&
          data.conversations.map((c) => {
            const turn =
              latest?.id === c.id && latest.replyText === c.reply_text ? latest : undefined;
            const urgent = c.safety_level === 'urgent';
            const showCare = !urgent && last?.safety_level !== 'urgent';
            return (
              <article key={c.id} className="turn">
                <div className="my-message">
                  {c.input_mode === 'voice' && (
                    <span>
                      <AudioLines size={15} />
                      {preview ? 'Sample transcript' : 'Voice message'}
                    </span>
                  )}
                  <p>{c.transcript}</p>
                </div>
                {urgent ? (
                  <Urgent message={c.reply_text} announce={false} />
                ) : (
                  <div className="reply">
                    <p>{c.reply_text}</p>
                    <Assistance value={c.assistance} history={history} vault={vault} />
                    <Sources
                      data={data}
                      conversation={c}
                      turn={turn}
                      history={history}
                      checkIn={checkIn}
                      vault={vault}
                    />
                    {turn && playback && (
                      <button
                        className="text-btn replay"
                        disabled={occupied || busy}
                        onClick={() => (speaking ? voice.stopPlayback() : void voice.play(turn))}
                      >
                        {speaking ? <Square size={15} /> : <Play size={15} />}
                        {speaking ? 'Stop audio' : 'Replay'}
                        {preview ? ' · silent preview' : ''}
                      </button>
                    )}
                    {showCare &&
                      c.suggested_activities_json.map((id) => {
                        const activity = data.care.find((a) => a.id === id);
                        return (
                          activity && (
                            <button key={id} className="launch-care" onClick={() => care(activity)}>
                              <Timer size={18} />
                              <span>
                                {activity.title} <small>· {activity.durationMinutes} min</small>
                              </span>
                              <ChevronRight size={17} />
                            </button>
                          )
                        );
                      })}
                  </div>
                )}
                {c.review && !c.id.startsWith('checkin-') && !preview && (
                  <div className="turn-actions">
                    <button
                      type="button"
                      className="text-btn"
                      disabled={busy || occupied}
                      onClick={() => {
                        voice.stopPlayback();
                        setLatest(undefined);
                        reviewMessage(c);
                      }}
                    >
                      Review message
                    </button>
                    {['corrected', 'interrupted'].includes(c.review.stage) && (
                      <button
                        type="button"
                        className="text-btn"
                        disabled={busy || occupied}
                        onClick={() =>
                          void send(c.transcript, undefined, {
                            id: c.id,
                            revision: c.review!.revision,
                          })
                        }
                      >
                        Ask again
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        {pending && !pending.corrected && pending.previous === last?.id && (
          <div className="my-message">
            <p>{pending.message}</p>
          </div>
        )}
        {pending && !alert && (
          <p className="muted" role="status">
            Preparing your reply…
          </p>
        )}
      </div>
      {reviewing && data.conversations.some((c) => c.id === reviewing.id && c.review) && (
        <MessageReview
          initial={reviewing}
          data={data}
          close={() => reviewMessage(undefined)}
          warn={warn}
          updated={refresh}
          ask={(id, revision, message) => void send(message, undefined, { id, revision })}
        />
      )}
      <div className="compose">
        {uncertainText && (
          <div className="interrupted-message">
            <p role="alert" className="muted">
              Your message may have arrived. Check History before sending it again. It won’t be
              resent automatically.
            </p>
            <div className="flex flex-wrap gap-3">
              <button type="button" className="text-btn" onClick={() => history(null)}>
                Check History
              </button>
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  verifyMessage('');
                  input.current?.focus();
                }}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  setText('');
                  verifyMessage('');
                }}
              >
                Discard draft
              </button>
            </div>
          </div>
        )}
        {error && (
          <p className="muted" role="alert">
            {error}{' '}
            {unassessed && 'The recording could not be assessed. Type a message or use a check-in.'}
          </p>
        )}
        {unassessed && (
          <div className="flex flex-wrap gap-3">
            <button type="button" className="text-btn" onClick={checkIn}>
              Quick check-in
            </button>
            <HelpButton label />
          </div>
        )}
        {localCheck && !alert && !occupied && (
          <div className="silent-actions">
            <button
              className="text-btn"
              onClick={() => {
                test(!testing);
                setUnassessed(false);
                setError('');
              }}
            >
              {testing ? 'End microphone check' : 'Test microphone'}
            </button>
            {testing && !empty && (
              <small>
                Listen on this phone only. No upload or transcription. Use a test sound.
              </small>
            )}
          </div>
        )}
        {!canRecord && !alert && !unassessed && (
          <div className="silent-actions">
            <small>Voice is off. Type below or use a</small>
            <button type="button" className="text-btn" onClick={checkIn}>
              Quick check-in
            </button>
          </div>
        )}
        {__HERSPACE_DEV__ && !alert && preview && !occupied && (
          <div className="sample-control">
            <button
              className="text-btn"
              disabled={busy || occupied}
              onClick={() => send(new Blob([previewSilence()], { type: 'audio/wav' }))}
            >
              <AudioLines size={16} />
              Try sample voice
            </button>
            <span>Sample transcript &amp; silent audio</span>
          </div>
        )}
        {canRecord && (
          <VoicePanel
            voice={voice}
            alert={!!alert}
            blocked={() => setError('Read the urgent guidance before recording.')}
            preview={preview}
            send={voiceAvailable ? send : undefined}
            write={() => input.current?.focus()}
            busy={busy}
          />
        )}
        <form onSubmit={submit} className="composer">
          <input
            aria-label="Your message"
            ref={input}
            placeholder="Write a message…"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (e.target.value.trim() !== uncertainText) verifyMessage('');
            }}
            disabled={!!pending || occupied}
            required
            maxLength={4000}
            autoComplete="off"
          />
          <button
            type="submit"
            aria-label="Send message"
            disabled={busy || occupied || !text.trim() || text.trim() === uncertainText}
            className="icon-btn"
          >
            <ArrowUp size={20} />
          </button>
        </form>
      </div>
    </div>
  );
}
