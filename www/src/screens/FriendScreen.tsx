import { phone } from '../native/runtime';
import {
  evaluateClinicalSafety,
  higherSafety,
  urgentAssessment,
} from '../../../src/domain/safety-rules';
import { useEffect, type ReactNode, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUp,
  AudioLines,
  BookOpen,
  ChevronRight,
  FileText,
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
  shortDate,
  type Activity,
  type State,
  type Safety,
  type Turn,
} from '../api';
import { useVoice } from '../hooks/useVoice';

import { HelpButton } from '../components/Sheet';
import { Urgent } from '../components/Urgent';
import { VoiceOrb } from '../components/VoiceOrb';
import '../styles/friend.css';

interface Props {
  alert?: ReactNode;
  warn: (safety: Safety) => void;
  checkIn: () => void;
  data: State;
  refresh: () => Promise<void>;
  care: (activity: Activity) => void;
}
type Conversation = State['conversations'][number];

function Sources({
  conversation,
  data,
  turn,
}: {
  conversation: Conversation;
  data: State;
  turn?: Turn;
}) {
  const memories = conversation.cited_memory_ids_json;
  const records = data.records.filter((r) => conversation.cited_record_ids_json.includes(r.id));
  const memory =
    turn?.memoryCitations.find((m) => m.kind === 'relief_outcome') ?? turn?.memoryCitations[0];
  const session = data.recentSessions.find((s) => memories.includes(s.id));
  const date =
    (memories[0] && data.sourceDates[memories[0]]) ?? memory?.recordedDate ?? session?.completed_at;
  if (!memories.length && !records.length) return null;
  return (
    <div className="sources" role="group" aria-label="Sources">
      {memories.length > 0 && date && (
        <span>
          <BookOpen size={13} />
          Remembered from {shortDate(date, true)} · {session?.activity_title ?? 'Check-in'}
        </span>
      )}
      {records.map((record) => (
        <span key={record.id}>
          <FileText size={13} />
          In your vault · {record.filename} · {shortDate(record.recorded_date, true)}
        </span>
      ))}
    </div>
  );
}

function VoiceReview({
  file,
  send,
  discard,
  preview,
}: {
  file: Blob;
  send?: () => void;
  discard: () => void;
  preview: boolean;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    const node = audio.current!;
    node.src = url;
    return () => {
      node.pause();
      node.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
  }, [file]);
  return (
    <div className="voice-review">
      <strong role="status">Review recording · Unsent</strong>
      <audio
        aria-label="Your unsent recording"
        controls
        controlsList="nodownload noplaybackrate"
        ref={audio}
      />
      <p>
        {!send
          ? 'Microphone check · ' +
            (file.type === 'audio/mp4'
              ? 'M4A / MP4'
              : file.type === 'audio/webm'
                ? 'WebM'
                : file.type) +
            ' · Stays on this phone. Nothing was transcribed or sent.'
          : __HERSPACE_DEV__ && preview
            ? 'This test uses a fixed transcript and silent reply. The sample does not assess your words.'
            : 'Sending shares this audio with Deepgram for transcription.'}
      </p>
      <div className="voice-controls">
        <button className="secondary" onClick={discard}>
          Discard
        </button>
        {send && (
          <button className="primary" onClick={send}>
            Send recording
          </button>
        )}
      </div>
    </div>
  );
}
export function FriendScreen({ data, refresh, care, alert, warn, checkIn }: Props) {
  const api = useApi();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{ message: string; previous?: string }>();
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
  const voiceEnabled = !!data.profile.voice_enabled;
  const sample = data.pregnancy
    ? 'My hips ache. What helped me last time?'
    : 'My lower back cramps are rough today and I’m exhausted.';
  const prompt = data.pregnancy
    ? 'What can I ask at my next visit?'
    : 'What helped my cramps last time?';
  const [clip, setClip] = useState<Blob>();
  const voice = useVoice(setClip, (reason) => {
    setUnassessed(!!reason && !reason.includes('Replay'));
    setError(reason);
  });
  const speaking = voice.phase === 'speaking';
  const listening = voice.phase === 'listening';
  const recording = listening || voice.phase === 'asking';
  const occupied = recording || !!clip;
  const last = data.conversations.at(-1);
  const empty = !last && !pending && !alert;
  const blocked = useRef(false);
  useEffect(() => {
    blocked.current = !!alert;
    if (alert || !canRecord) {
      setClip(undefined);
      voice.stopPlayback();
      voice.cancel();
    }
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
    setError('');
    voice.stopPlayback();
    try {
      await api('profile', { voice_enabled: voiceEnabled ? 0 : 1 }, 'PATCH');
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSavingVoice(false);
    }
  }

  async function send(body: string | Blob) {
    if (pending || document.hidden || (typeof body !== 'string' && !voiceAvailable)) return;
    const message = typeof body === 'string' ? body.trim() : preview ? sample : 'Voice message';
    if (!message) return;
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
    setPending({ message, previous: last?.id });
    setError('');
    voice.stopPlayback();
    if (voiceEnabled && local.level !== 'urgent') voice.prepareAudio();
    try {
      let turn: Turn;
      if (typeof body === 'string') {
        turn = await api<Turn>('companion/chat', { text: message, minimumLevel: local.level });
        setText('');
      } else {
        const form = new FormData();
        const extension = body.type.split(';')[0]?.split('/')[1] ?? 'webm';
        form.set('audio', body, 'message.' + extension);
        if (__HERSPACE_DEV__ && preview) form.set('previewTranscript', sample);
        turn = await api<Turn>('companion/voice', form);
      }
      if (
        !turn.transcript?.trim() ||
        !turn.replyText?.trim() ||
        !turn.safety?.rulesVersion ||
        !['caution', 'normal', 'urgent'].includes(turn.safety.level)
      ) {
        warn(urgentAssessment('unassessed'));
        throw new Error('No confirmed assessment was received.');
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
      setLatest(safety.level === 'urgent' ? undefined : turn);
      if (
        safety.level !== 'urgent' &&
        !blocked.current &&
        turn.audioBase64 &&
        voiceEnabled &&
        !document.hidden
      )
        void voice.play(turn);
      await refresh();
    } catch (e) {
      if (e instanceof ApiFailure && e.urgentAction) warn(urgentAssessment(e.urgentAction));
      setUnassessed(typeof body !== 'string' && !(e instanceof ApiFailure && e.urgentAction));
      setError(errorMessage(e));
    } finally {
      setPending(undefined);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void send(text);
  }
  const playback = latest?.audioBase64 && voiceAvailable && voiceEnabled;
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
            disabled={busy || occupied}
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
            {!testing && (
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
                    <Sources data={data} conversation={c} turn={turn} />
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
              </article>
            );
          })}
        {pending && pending.previous === last?.id && (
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
      <div className="compose">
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
        {canRecord && clip && !alert ? (
          <VoiceReview
            file={clip}
            preview={preview}
            discard={() => setClip(undefined)}
            send={
              !voiceAvailable
                ? undefined
                : () => {
                    setClip(undefined);
                    void send(clip);
                  }
            }
          />
        ) : (
          canRecord && (
            <div className="voice-controls">
              <button
                type="button"
                className="primary record"
                {...(alert
                  ? { onClick: () => setError('Read the urgent guidance before recording.') }
                  : voice.controls)}
                data-recording={recording}
                disabled={busy}
                onContextMenu={(e) => e.preventDefault()}
              >
                {recording ? <Square size={18} /> : <Mic size={20} />}
                <span aria-live="polite">
                  {listening
                    ? 'Stop & review'
                    : recording
                      ? 'Waiting for mic…'
                      : 'Hold to talk or tap to record'}
                </span>
              </button>
              {recording && (
                <button type="button" className="text-btn" onClick={voice.cancel}>
                  Cancel
                </button>
              )}
            </div>
          )
        )}
        <form onSubmit={submit} className="composer">
          <input
            aria-label="Your message"
            ref={input}
            placeholder="Write a message…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!!pending || occupied}
            required
            maxLength={4000}
            autoComplete="off"
          />
          <button
            type="submit"
            aria-label="Send message"
            disabled={busy || occupied || !text.trim()}
            className="icon-btn"
          >
            <ArrowUp size={20} />
          </button>
        </form>
      </div>
    </div>
  );
}
