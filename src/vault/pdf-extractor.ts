import { z } from 'zod';
import { documentType, downloadBytes } from './documents.js';
import { RecordFormatError, readDocument } from './searchable.js';
export { RecordFormatError } from './searchable.js';
import type { Biomarker, MedicalRecord } from '../storage/repositories.js';

export function printedDate(text: string) {
  const dates = new Set<string>();
  for (const line of text.split('\n')) {
    const match =
      /^\s*(?:date(?: of (?:collection|report|test))?|collected(?: on)?|collection date|sample date|recorded|reported(?: on)?|report date|test date)(?:\s*[:-]\s*|\s+)(\d{4}-\d\d-\d\d)(?=$|\s|T\d{2}:)/i.exec(
        line.replace(/[|*#]/g, ' '),
      );
    if (match && z.iso.date().safeParse(match[1]).success) dates.add(match[1]!);
  }
  return dates.size === 1 ? [...dates][0]! : null;
}

const chemistry = [
  ['Hemoglobin', /\b(?:ha?emoglobin|hgb|hb)\b/i, 'g/dL'],
  ['Ferritin', /\bferritin\b/i, 'ng/mL'],
  ['TSH', /\b(?:tsh|thyroid stimulating hormone)\b/i, 'mIU/L'],
  ['Vitamin D', /\b(?:vitamin d3?|25[ -]?oh d)\b/i, 'ng/mL'],
  ['Vitamin B12', /\b(?:vitamin b[ -]?12|b12|cobalamin)\b/i, 'pg/mL'],
  [
    'Fasting glucose',
    /\b(?:fasting (?:blood |plasma )?glucose|glucose[ ,/()-]*fasting|glucose)\b/i,
    'mg/dL',
  ],
] as const;

function flagFor(value: number, annotations: string): Biomarker['flag'] {
  if (/\b(?:low|L)\b/i.test(annotations)) return 'low';
  if (/\b(?:high|H)\b/i.test(annotations)) return 'high';
  if (/\b(?:normal|N)\b/i.test(annotations)) return 'normal';
  const range = annotations.match(
    /^\s*(?:(?:reference(?: range)?|range)\s*:?\s*)?[\[(]?(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)(?![\d.-])/i,
  );
  if (!range || Number(range[1]) > Number(range[2])) return 'info';
  return value < Number(range[1]) ? 'low' : value > Number(range[2]) ? 'high' : 'normal';
}

export function extractBiomarkers(text: string) {
  const biomarkers: Biomarker[] = [];
  for (const line of text
    .normalize('NFKC')
    .replace(/[|*]/g, ' ')
    .split(/[\n\r;]+/)) {
    if (line.length > 16384) continue;
    const pressure = line.match(
      /\b(?:blood pressure|bp)\s*[:=]?\s*(\d{2,3})\s*\/\s*(\d{2,3})\s*mm\s*hg\b/i,
    );
    if (pressure)
      biomarkers.push({
        name: 'Blood pressure',
        value: pressure[1] + '/' + pressure[2],
        unit: 'mmHg',
        flag: 'info',
      });
    const age = line.match(
      /\b(?:gestational age|ga)\s*[:=]?\s*(\d{1,2})\s*w(?:eeks?|ks?)?\s*(?:\+?\s*([0-6])\s*d(?:ays?)?)?\b/i,
    );
    if (age)
      biomarkers.push({
        name: 'Gestational age',
        value: age[1] + 'w' + (age[2] ? ' ' + age[2] + 'd' : ''),
        unit: '',
        flag: 'info',
      });
    for (const [name, marker, unit] of chemistry) {
      const match = marker.exec(line);
      if (!match) continue;
      let rest = line
        .slice(match.index + match[0].length)
        .trim()
        .replace(/^[ :=,]+/, '');
      const unitPattern = new RegExp('^' + unit.replace('/', '\\s*/\\s*') + '\\b', 'i');
      const before = rest.match(/^\(([^)]+)\)/);
      const unitBefore = before && unitPattern.test(before[1]!);
      if (unitBefore) rest = rest.slice(before[0].length).replace(/^[ :=,]+/, '');
      const number = rest.match(/^(\d+(?:[.,]\d+)?)\s*(?:(low|high|normal|[HLN])\b\s*)?/i);
      if (!number || number[1]!.length > 15 || /^\d+,\d{3}$/.test(number[1]!)) continue;
      const value = Number(number[1]!.replace(',', '.'));
      rest = rest.slice(number[0].length);
      if (!unitBefore && !unitPattern.test(rest)) continue;
      const annotations = (number[2] ?? '') + ' ' + rest.replace(unitPattern, '');
      const observedName =
        name === 'Fasting glucose' && !/fasting/i.test(match[0]) ? 'Glucose' : name;
      biomarkers.push({ name: observedName, value, unit, flag: flagFor(value, annotations) });
    }
  }
  return biomarkers;
}

export async function extractRecord(filename: string, bytes: Uint8Array) {
  const mime = documentType(filename);
  if (!mime)
    throw new RecordFormatError('Choose a PDF, Markdown or text document with a plain filename.');
  if (bytes.length > downloadBytes) throw new RecordFormatError('Choose a document up to 64 MiB.');
  const { text, parser, pageStarts } = await readDocument(mime, bytes);
  const biomarkers_json = extractBiomarkers(text);
  if (biomarkers_json.length > 1000)
    throw new RecordFormatError(
      'This report has too many results to review together. Choose a shorter report.',
    );
  const record_kind: MedicalRecord['record_kind'] = /ultrasound|gestational age|anatomy scan/i.test(
    filename + ' ' + text,
  )
    ? 'ultrasound'
    : /prescription/i.test(filename + ' ' + text)
      ? 'prescription'
      : biomarkers_json.length
        ? 'lab_panel'
        : 'other';
  const summary = biomarkers_json.length
    ? biomarkers_json.map(formatBiomarker).join(' · ')
    : text.slice(0, 180);
  return {
    extracted_text: text,
    biomarkers_json,
    record_kind,
    summary,
    origin: { mime, parser, pageStarts, reportedDate: printedDate(text) },
  };
}

export function formatBiomarker(b: Biomarker) {
  return [b.name, b.value, b.unit, b.flag === 'info' ? '' : `(${b.flag})`]
    .filter((value) => value !== '')
    .join(' ');
}
