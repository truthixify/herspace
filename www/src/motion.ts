import { useReducedMotion } from 'framer-motion';
export const CALM_SPRING = { type: 'spring', stiffness: 280, damping: 30, mass: 0.9 } as const;
export const GENTLE_EASE = [0.22, 1, 0.36, 1] as const;
export const STAGGER_STEP = 0.045;
export const TIMING = { enter: 0.28, exit: 0.18, notice: 5200 };
export function useCalmMotion() {
  const reduced = useReducedMotion();
  const spring = reduced ? { duration: 0 } : CALM_SPRING;
  const fade = { duration: reduced ? 0 : TIMING.enter, ease: GENTLE_EASE };
  return { reduced, spring, fade };
}
