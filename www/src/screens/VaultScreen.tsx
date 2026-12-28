import { shortDate, type State } from '../api';
export function VaultScreen({ data, choose }: { data: State; choose: (id: string) => void }) {
  return (
    <div className="screen">
      <h1>Vault</h1>
      {data.demo && (
        <label>
          Preview profile
          <select value={data.profile.id} onChange={(e) => choose(e.target.value)}>
            <option value="amara">Amara · Cycle</option>
            <option value="nadia">Nadia · Week 18</option>
          </select>
        </label>
      )}
      <h2>Medical records</h2>
      {data.records.length ? (
        data.records.map((r) => (
          <article key={r.id} className="flow">
            <h3>{r.filename}</h3>
            <p>{shortDate(r.recorded_date, true)}</p>
            <p>{r.summary}</p>
          </article>
        ))
      ) : (
        <p>No records saved yet.</p>
      )}
    </div>
  );
}
