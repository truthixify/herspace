export function reportQuestion(text: string) {
  return /\b(?:labs?|lab results?|blood (?:tests?|panel|work|results?)|test results?|medical records?|my records|(?:my|the|that|this|last|latest|previous|ultrasound|blood|reviewed) (?:\w+ )?reports?|ferritin|hemoglobin|haemoglobin|tsh|iron (?:level|result)|thyroid (?:test|result))\b/i.test(
    text,
  );
}
export function vaultQuestion(text: string) {
  return reportQuestion(text) || /\b(?:records|reports?|brief|visit|appointment)\b/i.test(text);
}
