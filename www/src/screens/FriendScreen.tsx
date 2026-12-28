import { useState, type FormEvent } from 'react';
import { api, errorMessage, type State } from '../api';
import { Urgent } from '../components/Urgent';
export function FriendScreen({ data, refresh }: { data: State; refresh: () => Promise<void> }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function send(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError('');
    try {
      await api('companion/chat', { text });
      setText('');
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="screen">
      <h1>Friend</h1>
      <p>How are you feeling, {data.profile.display_name}?</p>
      {data.conversations.map((c) => (
        <article key={c.id} className="flow">
          <strong>{c.transcript}</strong>
          {c.safety_level === 'urgent' ? <Urgent message={c.reply_text} /> : <p>{c.reply_text}</p>}
        </article>
      ))}
      <form className="form-stack" onSubmit={send}>
        <label>
          Your message
          <input value={text} onChange={(e) => setText(e.target.value)} required maxLength={4000} />
        </label>
        {error && <p role="alert">{error}</p>}
        <button disabled={pending || !text.trim()} className="primary">
          {pending ? 'Sending…' : 'Send'}
        </button>
      </form>
    </div>
  );
}
