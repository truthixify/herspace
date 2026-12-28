import { evaluateClinicalSafety } from './safety-rules.js';
export function periodSafety(flow: string, notes: string, currentOrRecentPregnancy: boolean) {
  const symptoms = flow === 'heavy' ? ['heavy_flow'] : flow === 'spotting' ? ['spotting'] : [];
  return evaluateClinicalSafety({ mode: 'cycle', symptoms, text: notes, currentOrRecentPregnancy });
}
