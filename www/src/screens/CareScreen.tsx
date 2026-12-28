import type { Activity, State } from '../api';
export function CareScreen({ data, selected }: { data: State; selected?: Activity }) {
  return (
    <div className="screen">
      <h1>Care</h1>
      {data.care.map((a) => (
        <details key={a.id} open={a.id === selected?.id}>
          <summary>
            {a.title} · {a.durationMinutes} min
          </summary>
          <ol className="flow">
            {a.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="muted">{a.gentleNote}</p>
        </details>
      ))}
    </div>
  );
}
