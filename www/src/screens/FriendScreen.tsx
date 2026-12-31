import { LoadingText } from '../components/LoadingText';
import type { HistoryItem } from '../../../src/server/history';
import { PendingTracking } from '../native/drafts';
import { phone } from '../native/runtime';
import {
  cautionAdvice,
  evaluateClinicalSafety,
  higherSafety,
  urgentAssessment,
} from '../../../src/domain/safety-rules';
import {
  useContext,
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
  Info,
  Mic,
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
import { Urgent } from '../components/Urgent';
import { VoiceOrb } from '../components/VoiceOrb';
import '../styles/friend.css';

interface Props {
  draft: { text: string; uncertain: string };
  sharing?: (choice: State['consents'][number]) => void;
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

function Assistance({ value }: { value: Conversation['assistance'] }) {
  if (!value || value.kind === 'preview') return null;
  let label: string;
  if (value.kind !== 'assisted') {
    const reason = {
      off: 'Model assistance off',
      blocked: 'Assistance paused',
      invalid: 'Couldn’t verify a model response',
      unavailable: 'Model unavailable',
    }[value.kind];
    label = 'Built-in reply · ' + reason;
  } else {
    const provider = {
      openai: 'OpenAI',
      anthropic: 'Anthropic',
      'google-gemini': 'Google Gemini',
      openrouter: 'OpenRouter',
    }[value.provider];
    label =
      'Assisted by ' +
      provider +
      (value.downstream ? ' via ' + value.downstream : '') +
      ' · ' +
      value.model;
  }
  return (
    <details className="assistance">
      <summary>
        <Info size={15} aria-hidden />
        Reply details
      </summary>
      <div>
        <strong>{label}</strong>
        <small>
          {value.kind === 'assisted'
            ? 'The model helped choose this reply from HerSpace’s reviewed responses.'
            : 'Homegirl used a built-in response for this message.'}
        </small>
      </div>
    </details>
  );
}

function Sources({
  conversation,
  data,
  busy,
  turn,
  history,
  checkIn,
  vault,
}: {
  conversation: Conversation;
  data: State;
  busy: boolean;
  turn?: Turn;
  history: Props['history'];
  checkIn: Props['checkIn'];
  vault: Props['vault'];
}) {
  const api = useApi();
  const [issue, report] = useState('');
  const [opening, setOpening] = useState(false);
  if (conversation.earlierRevision) {
    const inspect = async () => {
      if (busy || opening) return;
      report('');
      setOpening(true);
      try {
        const item = await api<HistoryItem>(
          'history/conversation/' + encodeURIComponent(conversation.id),
        );
        if (
          item.id !== conversation.id ||
          item.kind !== 'conversation' ||
          item.revision !== conversation.earlierRevision ||
          !('transcript' in item.value) ||
          item.value.transcript !== conversation.transcript
        ) {
          report('This message changed. Browse History to review the latest version.');
          return;
        }
        history(item);
      } catch (error) {
        report(errorMessage(error));
      } finally {
        setOpening(false);
      }
    };
    return (
      <div className="sources source-link">
        <button
          type="button"
          className="text-btn"
          disabled={opening || busy}
          onClick={() => void inspect()}
        >
          <BookOpen size={16} /> View saved message in History <ChevronRight size={16} />
        </button>
        {issue && <small role="alert">{issue}</small>}
        {issue && (
          <button type="button" className="text-btn" disabled={busy} onClick={() => history(null)}>
            Browse History
          </button>
        )}
      </div>
    );
  }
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
  sharing,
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
  const tracking = useContext(PendingTracking);
  const awaitingTracking = !!tracking;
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
  const autoplay = useRef<(() => boolean) | undefined>(undefined);
  const [unassessed, setUnassessed] = useState(false);
  const [savingVoice, setSavingVoice] = useState(false);
  const mounted = useRef(true);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null);

  const preview = __HERSPACE_DEV__ && data.demo && data.mode === 'preview';
  const permission = data.consents.find((row) => row.purpose === 'voice');
  const voiceAvailable = (__HERSPACE_DEV__ && data.demo) || !!permission?.enabled;
  const localCheck =
    __HERSPACE_DEV__ &&
    phone.installed &&
    phone.preview &&
    !voiceAvailable &&
    data.mode === 'preview';
  const [testing, test] = useState(false);
  const canRecord = !awaitingTracking && (voiceAvailable || (localCheck && testing));
  const voiceOff = !canRecord && !awaitingTracking && !alert;
  const [speakHere, setSpeakHere] = useState(preview);
  const playbackAllowed = voiceAvailable && !!data.profile.voice_enabled;
  const voiceEnabled = !awaitingTracking && playbackAllowed && speakHere;
  const sample = data.pregnancy
    ? 'My hips ache. What helped me last time?'
    : 'My lower back cramps are rough today and I’m exhausted.';
  const hasCareHistory = data.recentSessions.some(
    (session) => session.completed_at && data.currentSessionIds.includes(session.id),
  );
  const prompt =
    data.pregnancy || data.trackingStatus === 'undated'
      ? 'What can I ask at my next visit?'
      : hasCareHistory
        ? 'What helped last time?'
        : data.todayLog
          ? 'What was in my last check-in?'
          : 'Can you help me unwind?';
  const voice = useVoice(canRecord && !alert, (reason, playback) => {
    setUnassessed(!!reason && !playback);
    setError(reason);
  });
  useEffect(() => {
    if (!voiceEnabled) {
      voice.stopPlayback();
      setLatest(undefined);
      if (!playbackAllowed) setSpeakHere(false);
    }
  }, [voiceEnabled, playbackAllowed]);
  useLayoutEffect(() => {
    if (!latest || pending) return;
    const saved = data.conversations.find((row) => row.id === latest.id);
    if (
      alert ||
      !voiceEnabled ||
      !saved ||
      saved.reply_text !== latest.replyText ||
      saved.review?.revision !== latest.review?.revision ||
      (!saved.audio_available && latest.audioBase64)
    ) {
      autoplay.current = undefined;
      voice.stopPlayback();
      setLatest(undefined);
      return;
    }
    // A second device may change the timeline between assessment and delivery of the audio.
    const play = autoplay.current;
    autoplay.current = undefined;
    if (latest.audioBase64 && play?.()) void voice.play(latest);
  }, [latest, data.conversations, pending, voiceEnabled, !!alert]);
  const speaking = voice.phase === 'speaking';
  const listening = voice.phase === 'listening';
  const recording = listening || voice.phase === 'asking' || voice.phase === 'finishing';
  const occupied = recording || !!voice.clip;
  const last = data.conversations.at(-1);
  const review = (['model', 'memory', 'voice'] as const)
    .map((purpose) => data.consents.find((item) => item.purpose === purpose))
    .find((item) => item?.configured && item.permission === 'review' && item.approval);
  const empty = !last && !pending && !alert;
  const blocked = useRef(false);
  useEffect(() => {
    blocked.current = !!alert || awaitingTracking;
    if (alert || !canRecord) setLatest(undefined);
  }, [!!alert, canRecord, awaitingTracking]);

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

  useLayoutEffect(() => {
    const box = thread.current;
    if (!box || alert || last?.safety_level === 'urgent') return;
    let height = box.clientHeight;
    const resize = new ResizeObserver(() => {
      const nearEnd = box.scrollHeight - box.scrollTop - height < 48;
      height = box.clientHeight;
      if (nearEnd || document.activeElement === input.current) box.scrollTop = box.scrollHeight;
    });
    resize.observe(box);
    return () => resize.disconnect();
  }, [!!alert, last?.safety_level]);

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
    if (awaitingTracking) return;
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
      if (safe && voiceEnabled && mayPlay() && !turn.audioBase64)
        setError('Spoken reply unavailable. The full text is here.');
      await refresh();
      if (mounted.current && safe && !blocked.current && voiceEnabled && mayPlay()) {
        autoplay.current = mayPlay;
        setLatest(turn);
      }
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
        <h1>Homegirl</h1>
        {!empty && <VoiceOrb analyser={voice.analyser} speaking={speaking} />}
        {voiceOff &&
          permission?.configured &&
          permission.approval &&
          sharing &&
          review?.purpose !== 'voice' && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Review voice sharing"
              onClick={() => sharing(permission)}
            >
              <Mic size={21} />
            </button>
          )}
        {voiceAvailable && !awaitingTracking && (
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
        aria-label="Your conversation with Homegirl"
        aria-live="polite"
        tabIndex={0}
      >
        {empty && (
          <div className="friend-welcome">
            <VoiceOrb analyser={voice.analyser} speaking={speaking} />
            <h2>
              {localCheck && testing ? (
                listening ? (
                  <LoadingText>Recording on this phone</LoadingText>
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
            {localCheck && testing && <p>Nothing is sent or transcribed. Use a test sound.</p>}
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
                ) : awaitingTracking ? (
                  <div className="reply">
                    <p>
                      {c.safety_level === 'caution'
                        ? cautionAdvice
                        : 'Reply paused until tracking is up to date.'}
                    </p>
                  </div>
                ) : (
                  <div className="reply">
                    <p>{c.reply_text}</p>
                    {c.assistance?.kind === 'assisted' &&
                      c.assistance.selection.focus === 'calendar' && (
                        <button
                          type="button"
                          className="text-btn reply-link"
                          onClick={() => history('calendar')}
                        >
                          Open calendar <ChevronRight size={15} />
                        </button>
                      )}
                    {c.assistance?.kind === 'assisted' &&
                      c.assistance.selection.focus === 'records' && (
                        <button
                          type="button"
                          className="text-btn reply-link"
                          onClick={() => vault()}
                        >
                          Open Vault <ChevronRight size={15} />
                        </button>
                      )}
                    <Sources
                      data={data}
                      busy={busy || occupied}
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
                    {showCare && (
                      <div className="reply-care">
                        {c.suggested_activities_json.map((id) => {
                          const activity = data.care.find((a) => a.id === id);
                          return (
                            activity && (
                              <button
                                key={id}
                                className="launch-care"
                                onClick={() => care(activity)}
                              >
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
                  </div>
                )}
                {!preview && (c.assistance || c.review) && (
                  <div className="turn-actions">
                    {!urgent && !awaitingTracking && <Assistance value={c.assistance} />}
                    {c.review && !c.id.startsWith('checkin-') && (
                      <>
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
                        {!awaitingTracking &&
                          ['corrected', 'interrupted'].includes(c.review.stage) && (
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
                      </>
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
            <LoadingText>Homegirl is replying</LoadingText>
          </p>
        )}
        {sharing &&
          review &&
          !alert &&
          !awaitingTracking &&
          !busy &&
          !occupied &&
          last?.safety_level !== 'urgent' && (
            <button type="button" className="sharing-review" onClick={() => sharing(review)}>
              <span>
                {review.purpose === 'model'
                  ? 'Review reply sharing'
                  : review.purpose === 'voice'
                    ? 'Review voice sharing'
                    : 'Review memory sharing'}
              </span>
              <ChevronRight size={16} />
            </button>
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
            {unassessed && permission?.permission === 'withdrawn' && 'Voice is off. '}
            {error}{' '}
            {unassessed && 'The recording could not be assessed. Type a message or use a check-in.'}
          </p>
        )}
        {(unassessed || (empty && voiceOff)) && (
          <div className="silent-actions">
            <button type="button" className="text-btn" onClick={checkIn}>
              Quick check-in
            </button>
          </div>
        )}
        {localCheck && !awaitingTracking && !alert && !occupied && (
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
        {awaitingTracking && !alert && (
          <p className="muted" role="status">
            {tracking === 'refresh'
              ? 'Tracking changed. Reconnect to check your settings.'
              : tracking === 'dates'
                ? 'Cycle dates changed. Reconnect to check your estimates.'
                : 'Waiting for your check-in to sync.'}{' '}
            Your message stays here until you send it.
          </p>
        )}
        {__HERSPACE_DEV__ && !alert && !awaitingTracking && preview && !occupied && (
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
        <form
          onSubmit={submit}
          className="composer"
          onPointerDown={(event) => {
            drag.current =
              event.isPrimary &&
              event.pointerType === 'touch' &&
              document.activeElement === input.current &&
              document.documentElement.hasAttribute('data-keyboard')
                ? { pointer: event.pointerId, x: event.clientX, y: event.clientY }
                : null;
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            const dx = Math.abs(event.clientX - start.x);
            const dy = event.clientY - start.y;
            if (dy < -10 || dx > Math.max(12, dy)) drag.current = null;
            else if (dy >= 32) {
              drag.current = null;
              input.current?.blur();
            }
          }}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
        >
          <input
            aria-label="Your message"
            ref={input}
            enterKeyHint="send"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing)
                event.currentTarget.blur();
            }}
            placeholder="Ask Homegirl…"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (e.target.value.trim() !== uncertainText) verifyMessage('');
              if (awaitingTracking)
                warn(
                  evaluateClinicalSafety({
                    mode: data.profile.mode,
                    currentOrRecentPregnancy: data.currentOrRecentPregnancy,
                    text: e.target.value,
                  }),
                );
            }}
            disabled={!!pending || occupied}
            required
            maxLength={4000}
            autoComplete="off"
          />
          <button
            type="submit"
            aria-label="Send message"
            disabled={
              awaitingTracking || busy || occupied || !text.trim() || text.trim() === uncertainText
            }
            className="icon-btn"
          >
            <ArrowUp size={20} />
          </button>
        </form>
      </div>
    </div>
  );
}
