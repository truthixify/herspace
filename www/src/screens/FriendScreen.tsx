import { useEffect, useRef, useState, type FormEvent } from 'react';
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
import { api, errorMessage, shortDate, type Activity, type State, type Turn } from '../api';
import { useVoice } from '../hooks/useVoice';

import { Urgent } from '../components/Urgent';
import { VoiceOrb } from '../components/VoiceOrb';
import '../styles/friend.css';

interface Props {
  activeAlert?: string;
  acknowledge: () => void;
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
  const date = memory?.recordedDate ?? session?.completed_at;
  if (!memories.length && !records.length) return null;
  return (
    <div className="sources" role="group" aria-label="Sources">
      {memories.length > 0 && (
        <span>
          <BookOpen size={13} />
          {date ? 'Remembered from ' + shortDate(date) : 'From your history'}
        </span>
      )}
      {records.map((record) => (
        <span key={record.id}>
          <FileText size={13} />
          In your vault · {record.filename}
        </span>
      ))}
    </div>
  );
}

export function FriendScreen({ data, refresh, care, activeAlert, acknowledge }: Props) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{ message: string; previous?: string }>();
  const [latest, setLatest] = useState<Turn>();
  const [savingVoice, setSavingVoice] = useState(false);
  const mounted = useRef(true);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const preview = data.mode === 'preview';
  const voiceEnabled = !!data.profile.voice_enabled;
  const sample = data.pregnancy
    ? 'My hips ache. What helped me last time?'
    : 'My lower back cramps are rough today and I’m exhausted.';
  const prompt = data.pregnancy
    ? 'What can I ask at my next visit?'
    : 'What helped my cramps last time?';
  const voice = useVoice((audio) => void send(audio), setError);
  const speaking = voice.phase === 'speaking';
  const listening = voice.phase === 'listening';
  const recording = listening || voice.phase === 'asking';
  const last = data.conversations.at(-1);
  const empty = !last && !pending;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const box = thread.current;
    if (!box) return;
    if (last?.safety_level === 'urgent' && !pending) {
      box.querySelector('article:last-of-type .urgent')?.scrollIntoView({ block: 'center' });
    } else box.scrollTop = box.scrollHeight;
  }, [last?.id, last?.safety_level, pending, latest?.id]);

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
    if (pending) return;
    const message = typeof body === 'string' ? body.trim() : preview ? sample : 'Voice message';
    if (!message) return;
    setPending({ message, previous: last?.id });
    setError('');
    voice.stopPlayback();
    if (voiceEnabled) voice.prepareAudio();
    try {
      let turn: Turn;
      if (typeof body === 'string') {
        turn = await api<Turn>('companion/chat', { text: message });
        setText('');
      } else {
        const form = new FormData();
        const extension = body.type.split('/')[1] ?? 'webm';
        form.set('audio', body, 'message.' + extension);
        if (preview) form.set('previewTranscript', sample);
        turn = await api<Turn>('companion/voice', form);
      }
      if (!mounted.current) return;
      setLatest(turn);
      if (turn.audioBase64 && voiceEnabled && !document.hidden) void voice.play(turn);
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(undefined);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void send(text);
  }
  const playback = latest?.audioBase64 && voiceEnabled;
  const busy = !!pending || savingVoice;
  return (
    <div className={'friend-screen' + (empty ? ' introduction' : '')}>
      <div className="section-head friend-head">
        <h1>Friend</h1>
        {!empty && <VoiceOrb analyser={voice.analyser} speaking={speaking} />}
        <button
          className="icon-btn"
          aria-label={voiceEnabled ? 'Mute spoken replies' : 'Enable spoken replies'}
          title={voiceEnabled ? 'Mute spoken replies' : 'Enable spoken replies'}
          onClick={toggleVoice}
          disabled={busy || recording}
        >
          {voiceEnabled ? <Volume2 size={21} /> : <VolumeX size={21} />}
        </button>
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
              {listening ? (
                'I’m listening.'
              ) : (
                <>
                  What’s on your mind, <em>{data.profile.display_name}?</em>
                </>
              )}
            </h2>
            <p>Talk or type, at your own pace.</p>
            <button
              className="prompt"
              disabled={busy || recording}
              onClick={() => {
                setText(prompt);
                input.current?.focus();
              }}
            >
              {prompt}
              <ChevronRight size={16} />
            </button>
          </div>
        )}
        {data.conversations.map((c) => {
          const turn = latest?.id === c.id ? latest : undefined;
          const urgent = c.safety_level === 'urgent';
          const showCare = !urgent && !activeAlert && last?.safety_level !== 'urgent';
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
                <>
                  <Urgent message={c.reply_text} />
                  {activeAlert === c.id && (
                    <button className="secondary" onClick={acknowledge}>
                      I’ve read this alert
                    </button>
                  )}
                </>
              ) : (
                <div className="reply">
                  <p>{c.reply_text}</p>
                  <Sources data={data} conversation={c} turn={turn} />
                  {turn && playback && (
                    <button
                      className="text-btn replay"
                      disabled={recording || busy}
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
        {pending && (
          <p className="muted" role="status">
            Preparing your reply…
          </p>
        )}
      </div>
      <div className="compose">
        {error && (
          <p className="muted" role="alert">
            {error}
          </p>
        )}
        {preview && (
          <div className="sample-control">
            <button
              className="text-btn"
              disabled={busy || recording}
              onClick={() => send(new Blob([previewSilence()], { type: 'audio/wav' }))}
            >
              <AudioLines size={16} />
              Try sample voice
            </button>
            <span>Sample transcript &amp; silent audio</span>
          </div>
        )}
        <div className="voice-controls">
          <button
            type="button"
            className="primary record"
            {...voice.controls}
            aria-pressed={recording}
            disabled={busy}
            onContextMenu={(e) => e.preventDefault()}
          >
            {recording ? <Square size={18} /> : <Mic size={20} />}
            {listening
              ? 'Stop & send'
              : recording
                ? 'Waiting for mic…'
                : 'Hold to talk or tap to record'}
          </button>
          {recording && (
            <button type="button" className="text-btn" onClick={voice.cancel}>
              Cancel
            </button>
          )}
        </div>
        <form onSubmit={submit} className="composer">
          <input
            aria-label="Your message"
            ref={input}
            placeholder="Write a message…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!!pending || recording}
            required
            maxLength={4000}
            autoComplete="off"
          />
          <button
            type="submit"
            aria-label="Send message"
            disabled={busy || recording || !text.trim()}
            className="icon-btn"
          >
            <ArrowUp size={20} />
          </button>
        </form>
      </div>
    </div>
  );
}
