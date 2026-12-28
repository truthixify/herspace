import { fields, fieldName, declinedAnswers, type Answer } from '../../../src/domain/check-in';
export const declinedFields = (form: FormData) => declinedAnswers.parse(form.getAll('declined'));
export function DeclinedAnswers({ saved }: { saved?: Answer[] }) {
  return (
    <details className="declined">
      <summary>Prefer not to say{saved?.length ? ' · ' + saved.length : ''}</summary>
      <p>Choose the questions you prefer not to answer. Other blank fields stay unrecorded.</p>
      <div className="chips">
        {fields.map((key) => (
          <label key={key}>
            <input
              className="sr-only"
              type="checkbox"
              aria-label={'Decline ' + fieldName[key].toLowerCase()}
              name="declined"
              value={key}
              defaultChecked={saved?.includes(key)}
            />
            <span>Skip {fieldName[key].toLowerCase()}</span>
          </label>
        ))}
      </div>
    </details>
  );
}
