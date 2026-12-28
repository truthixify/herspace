import { proofFor as developmentProof, type Identity } from './Identity';

export async function proofFor(value: string) {
  if (__HERSPACE_DEV__) return developmentProof(value as Identity);
  if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new Error('Verify your account to continue.');
  return { 'X-HerSpace-Verification': value };
}
