import {
  pregnancyContext,
  pregnancyLabels,
  type PregnancyContext,
} from '../../../src/domain/tracking';

export function PregnancyContextField({ value }: { value?: PregnancyContext | null }) {
  return (
    <label>
      Pregnancy status (optional)
      <select name="pregnancy_context" defaultValue={value ?? ''}>
        <option value="">Leave blank</option>
        {pregnancyContext.options.map((answer) => (
          <option key={answer} value={answer}>
            {pregnancyLabels[answer]}
          </option>
        ))}
      </select>
      <small>This helps us check for warning signs.</small>
    </label>
  );
}
