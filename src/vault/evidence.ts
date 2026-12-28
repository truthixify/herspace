import { stamp } from '../connectors/assignment.js';
import type { ConsentLedger } from '../domain/consent.js';
import type { MedicalRecord, Store, Biomarker } from '../storage/repositories.js';
import { readings } from './pdf-extractor.js';
import { documentInfo } from './original.js';

export function locateValues(store: Store, record: MedicalRecord, version: number) {
  const original = documentInfo(store, record, version);
  const parsed = readings(record.extracted_text, original?.pageStarts);
  const evidence = record.biomarkers_json.map((value, i) => {
    const reading = parsed[i];
    if (
      !reading ||
      value.name !== reading.value.name ||
      value.value !== reading.value.value ||
      value.unit !== reading.value.unit ||
      value.flag !== reading.value.flag
    )
      return null;
    const { basis, mark, token, printedUnit, page, line, context, clipped } = reading;
    return { basis, mark, token, printedUnit, page, line, context, clipped };
  });
  return { original, evidence, sourceLines: evidence.map((r) => r?.context ?? null) };
}

export function reviewPermissions(
  consent: ConsentLedger,
  source: string,
  version: number,
  revision: number,
) {
  const permission = (purpose: 'memory' | 'model') => {
    const grant = consent.grant(purpose);
    const additional = consent.grant(purpose === 'memory' ? 'document-memory' : 'document-model');
    return grant && additional
      ? stamp(['report', source, version, revision, purpose, grant, additional])
      : null;
  };
  return { memory: permission('memory'), model: permission('model') };
}

export function forMemory(results: Biomarker[]) {
  return results
    .map((v) => [v.name, v.value, v.unit].filter((item) => item !== '').join(' '))
    .join(' · ');
}
