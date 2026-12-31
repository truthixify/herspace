import { useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { useCalmMotion, GENTLE_EASE } from '../motion';
import type { SignalMeter } from '../voice/recorder';

export function VoiceOrb({ analyser, speaking }: { analyser?: SignalMeter; speaking: boolean }) {
  const { reduced } = useCalmMotion();
  const bars = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const elements = [...bars.current!.querySelectorAll('i')];
    for (const el of elements) el.style.removeProperty('transform');
    if (reduced || !analyser) return;
    const signal = new Uint8Array('frequencyBinCount' in analyser ? analyser.frequencyBinCount : 0);
    let frame: number;
    const update = () => {
      if ('getByteFrequencyData' in analyser) analyser.getByteFrequencyData(signal);
      elements.forEach((el, i) => {
        const volume =
          'level' in analyser ? analyser.level : (signal[2 + Math.abs(i - 5) * 6 + i] ?? 0) / 255;
        el.style.transform = 'scaleY(' + (0.18 + volume) + ')';
      });
      frame = requestAnimationFrame(update);
    };
    update();
    return () => cancelAnimationFrame(frame);
  }, [analyser, reduced]);
  return (
    <span aria-hidden="true" className={'orb' + (speaking ? ' speaking' : '')}>
      {[0, 1, 2].map((index) => (
        <motion.span
          key={index}
          className="voice-wave"
          initial={false}
          animate={reduced ? { scale: 1 } : { scale: [0.96, 1.045, 0.96] }}
          transition={
            reduced
              ? { duration: 0 }
              : {
                  duration: analyser ? 2 : 4.8,
                  ease: GENTLE_EASE,
                  delay: index * 0.17,
                  repeat: Infinity,
                }
          }
        />
      ))}
      <span ref={bars} className="signal">
        {[5, 10, 17, 12, 24, 30, 19, 24, 13, 9, 5].map((height, i) => (
          <i key={i} style={{ height }} />
        ))}
      </span>
    </span>
  );
}
