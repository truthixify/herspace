import type { Safety } from './safety-rules.js';
export * from './safety-rules.js';

const unsafeReply =
  /\b(\d+(?:\.\d+)?\s*(?:mcg|mg|g|ml|iu|units?|tablets?|pills?|capsules?)|(?:take|use|start|increase|double|stop|prescribe|recommend)\b.{0,45}\b(?:dose|medication|pills?|tablets?|aspirin|ibuprofen|acetaminophen|paracetamol|naproxen|injections?|capsules?|antibiotics?)|you (?:likely |definitely |probably |may |might |could )?(?:have|suffer from|are diagnosed with)|diagnos\w*|(?:this|that|it) (?:means|indicates|is|sounds like|looks like)|no need (?:to|for)|nothing to worry about|ignore (?:the|your))\b/i;

export function safeSentences(reply: string) {
  const clean = reply
    .trim()
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((line) => !unsafeReply.test(line))
    .join(' ')
    .trim();
  return clean || 'I’m here with you. Let’s write down what you noticed for your clinician.';
}

export function sanitizeCompanionReply(reply: string, safety: Safety) {
  if (safety.level === 'urgent') return safety.bannerBody!;
  const body = safeSentences(reply);
  return safety.level === 'caution' ? [body, ...safety.actionAdvice].join(' ') : body;
}
