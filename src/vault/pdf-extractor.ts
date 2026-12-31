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
    /\b(?:fasting\s+(?:(?:blood|plasma)\s+)?glucose\b|glucose\b(?:[\s,/\p{Pd}]*\(?(?:(?:non|not|no)[\s\p{Pd}]*)?fasting\b\)?)?)/iu,
    'mg/dL',
  ],
] as const;

export type Reading = {
  value: Biomarker;
  token: string;
  printedUnit: string;
  basis: 'printed' | 'range' | 'none' | 'uncertain';
  mark: string | null;
  page: number;
  line: number;
  context: string;
  clipped: boolean;
};
function flagFor(
  value: number,
  leading: string | undefined,
  following: string,
): Pick<Reading, 'basis' | 'mark'> & { flag: Biomarker['flag'] } {
  const end = following.trim();
  const label = /^(?:\(|\[)?(low|high|normal|[HLN])\b/i.exec(end)?.[1];
  const labels = [leading, label].filter((v): v is string => !!v);
  const code = (word: string) =>
    /^l/i.test(word)
      ? ('low' as const)
      : /^h/i.test(word)
        ? ('high' as const)
        : ('normal' as const);
  const mark = labels[0];
  if (mark) {
    if (
      labels.some((v) => code(v) !== code(mark)) ||
      /^(?:(?:low|high|normal|[HLN])\s+){1,2}(?:low|high|normal|[HLN])\b/i.test(end)
    )
      return { basis: 'uncertain', flag: 'info', mark: null };
    return { basis: 'printed', mark, flag: code(mark) };
  }
  const range =
    /^(?:(?:reference(?: range)?|range)\s*:?\s*)?[\[(]?(\d{1,12}(?:\.\d{1,8})?)\s*(?:-|–|to)\s*(\d{1,12}(?:\.\d{1,8})?)(?=$|\s|[\])])/i.exec(
      end,
    );
  if (!range) return { basis: 'none', flag: 'info', mark: null };
  if (Number(range[1]) > Number(range[2])) return { basis: 'uncertain', flag: 'info', mark: null };
  return {
    basis: 'range',
    mark: range[1] + '–' + range[2],
    flag: value < Number(range[1]) ? 'low' : value > Number(range[2]) ? 'high' : 'normal',
  };
}

function afterLabel(text: string) {
  // A comma immediately before digits may be a decimal separator.
  return text.trim().replace(/^(?:[\s:=]|,(?=\s))+/u, '');
}

export function readings(text: string, pageStarts: number[] = [0]) {
  const found: Reading[] = [];
  let page = 1,
    lineNumber = 0;
  for (const row of text.matchAll(/[^\r\n]+|\r\n?|\n/g)) {
    if (row.index >= pageStarts[page]!) {
      page++;
      lineNumber = 0;
    }
    if (/^[\r\n]/.test(row[0])) {
      lineNumber++;
      continue;
    }
    for (const original of row[0].split(';')) {
      if (!original.trim() || original.length > 16384) continue;
      const line = original.normalize('NFKC').replace(/[|*]/g, ' ');
      function add(
        value: Biomarker,
        token: string,
        printedUnit: string,
        basis: Reading['basis'] = 'none',
        mark: string | null = null,
      ) {
        found.push({
          value,
          token,
          printedUnit,
          basis,
          mark,
          page,
          line: lineNumber + 1,
          context: original.trim().slice(0, 600),
          clipped: original.trim().length > 600,
        });
        if (found.length > 1000)
          throw new RecordFormatError(
            'This report has too many results to review together. Choose a shorter report.',
          );
      }
      const pressure = line.match(
        /\b(?:blood pressure|bp)\s*[:=]?\s*(\d{2,3})\s*\/\s*(\d{2,3})\s*(mm\s*hg)\b/i,
      );
      if (pressure) {
        const value = pressure[1] + '/' + pressure[2];
        add(
          { name: 'Blood pressure', value, unit: pressure[3]!, flag: 'info' },
          value,
          pressure[3]!,
        );
      }
      const age = line.match(
        /\b(?:gestational age|ga)\s*[:=]?\s*(\d{1,2})\s*w(?:eeks?|ks?)?\s*(?:\+?\s*([0-6])\s*d(?:ays?)?)?\b/i,
      );
      if (
        age &&
        (age[2] || !/^\s*(?:\+|\d+\s*d(?:ays?)?\b)/i.test(line.slice(age.index! + age[0].length)))
      ) {
        const value = age[1] + 'w' + (age[2] ? ' ' + age[2] + 'd' : '');
        add({ name: 'Gestational age', value, unit: '', flag: 'info' }, value, '');
      }
      for (const [name, marker, unit] of chemistry) {
        const match = marker.exec(line);
        if (!match) continue;
        let rest = afterLabel(line.slice(match.index + match[0].length));
        const unitPattern = new RegExp('^' + unit.replace('/', '\\s*/\\s*') + '\\b', 'i');
        const before = rest.match(/^\(([^)]+)\)/);
        const unitBefore = before?.[1]?.trim();
        if (before) {
          if (!unitBefore || unitBefore.match(unitPattern)?.[0] !== unitBefore) continue;
          rest = afterLabel(rest.slice(before[0].length));
        }
        const number = rest.match(/^(\d+(?:[.,]\d+)?)\s*(?:(low|high|normal|[HLN])\b\s*)?/i);
        if (!number || number[1]!.length > 15 || /^\d+,\d{3}$/.test(number[1]!)) continue;
        const value = Number(number[1]!.replace(',', '.'));
        rest = rest.slice(number[0].length);
        const unitAfter = rest.match(unitPattern)?.[0];
        const printedUnit = unitBefore ?? unitAfter;
        if (
          !printedUnit ||
          (unitBefore &&
            !unitAfter &&
            rest &&
            !/^[\[(]?\s*(?:(?:low|high|normal|[HLN]|reference|range)\b|\d+(?:\.\d+)?\s*(?:-|–|to)\s*\d)/i.test(
              rest,
            ))
        )
          continue;
        const { flag, basis, mark } = flagFor(value, number[2], rest.replace(unitPattern, ''));
        const observedName =
          name === 'Fasting glucose' &&
          (!/\bfasting\b/i.test(match[0]) || /\b(?:non|not|no)[\s\p{Pd}]*fasting\b/iu.test(line))
            ? 'Glucose'
            : name;
        add(
          { name: observedName, value, unit: printedUnit, flag },
          number[1]!,
          printedUnit,
          basis,
          mark,
        );
      }
    }
  }
  return found;
}
export function extractBiomarkers(text: string) {
  return readings(text).map((r) => r.value);
}

export async function extractRecord(filename: string, bytes: Uint8Array) {
  const mime = documentType(filename);
  if (!mime)
    throw new RecordFormatError('Choose a PDF, Markdown or text document with a plain filename.');
  if (bytes.length > downloadBytes) throw new RecordFormatError('Choose a document up to 64 MiB.');
  const { text, parser, pageStarts } = await readDocument(mime, bytes);
  const biomarkers_json = extractBiomarkers(text);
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
