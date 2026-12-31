import { motion, AnimatePresence } from 'framer-motion';
import { useContext } from 'react';
import { PendingTracking } from '../native/drafts';
import { Droplet, Sprout, Sun, Moon, CalendarDays, Leaf } from 'lucide-react';
import type { State } from '../api';
import { useCalmMotion, TIMING, GENTLE_EASE } from '../motion';

const phases = ['menstrual', 'follicular', 'ovulatory', 'luteal'] as const;
const colors = [
  'var(--accent-primary)',
  'var(--accent-sage)',
  'var(--accent-amber)',
  'var(--accent-luteal)',
];
const icons = { menstrual: Droplet, follicular: Sprout, ovulatory: Sun, luteal: Moon };
const point = (angle: number, r: number) => {
  const theta = ((angle - 90) * Math.PI) / 180;
  return { x: 130 + r * Math.cos(theta), y: 130 + r * Math.sin(theta) };
};

export function CycleRing({ data, open }: { data: State; open: () => void }) {
  const { cycle, pregnancy } = data;
  const pending = useContext(PendingTracking);
  const datesChanged = pending === 'dates' && data.trackingStatus === 'cycle';
  const { reduced, spring, fade } = useCalmMotion();
  const total = pregnancy ? 40 : (cycle?.cycleLength ?? 28);
  const current = pregnancy?.gestationalWeeks ?? cycle?.cycleDay ?? 1;
  const end = cycle?.periodLength ?? 5;
  const ovulation = cycle?.ovulationDay ?? 14;
  const bounds = pregnancy
    ? [0, 13, 27, 40]
    : [0, end, Math.max(end, ovulation - 3), Math.max(end, ovulation + 1), total];
  const phase = cycle?.phase ?? 'menstrual';
  const active = pregnancy ? pregnancy.trimester - 1 : phases.indexOf(phase);
  const palette = pregnancy
    ? ['var(--accent-sage)', 'var(--accent-sage)', 'var(--accent-sage)']
    : colors;
  const angle = ((Math.min(current, total) - 0.5) * 360) / total;
  const Icon = pregnancy ? Sprout : cycle ? icons[phase] : data.cycleEnabled ? CalendarDays : Leaf;
  const label = pregnancy ? 'Week ' + current : 'Day ' + current;
  const caption = datesChanged
    ? 'Cycle dates changed'
    : pending === 'refresh'
      ? 'Tracking changed'
      : pregnancy
        ? `Day ${pregnancy.remainderDays} · Trimester ${pregnancy.trimester}`
        : cycle
          ? phase[0]!.toUpperCase() + phase.slice(1) + ' phase'
          : data.trackingStatus === 'paused'
            ? 'Updates paused'
            : data.trackingStatus === 'beyond-range'
              ? 'Review dates'
              : data.trackingStatus === 'recovery'
                ? 'Recovery'
                : data.trackingStatus === 'quiet'
                  ? 'Your space'
                  : data.trackingStatus === 'wellbeing'
                    ? 'Everyday wellbeing'
                    : !data.cycleEnabled && data.trackingStatus === 'cycle'
                      ? 'Estimates paused'
                      : data.trackingStatus === 'undated'
                        ? 'Add your dates'
                        : 'Add your dates';
  const size = pregnancy?.milestone?.size;
  const hint =
    datesChanged || pending === 'refresh'
      ? 'Tap to refresh'
      : pregnancy && size
        ? /^(a|an) /i.test(size)
          ? 'Size of ' + size.toLowerCase()
          : size
        : pregnancy
          ? 'Estimated from your dates'
          : !cycle
            ? data.cycleEnabled
              ? 'Log a period'
              : data.trackingStatus === 'undated'
                ? 'See your week'
                : data.trackingStatus === 'cycle'
                  ? 'Review tracking'
                  : 'Tracking preferences'
            : cycle.daysOverdue
              ? `${cycle.daysOverdue}d past estimate`
              : cycle.daysUntilNextPeriod === 0
                ? 'Period expected today'
                : `Next period in ${cycle.daysUntilNextPeriod} ${cycle.daysUntilNextPeriod === 1 ? 'day' : 'days'}`;
  return (
    <button className={pregnancy ? 'cycle-ring prenatal' : 'cycle-ring'} onClick={open}>
      <svg aria-hidden="true" viewBox="0 0 260 260" fill="none">
        <circle cx="130" cy="130" r="96" fill="var(--surface)" fillOpacity=".68" />
        {!cycle && !pregnancy ? (
          <g stroke="var(--outline)">
            <circle cx="130" cy="130" r="107" strokeWidth="2.5" />
            <circle
              cx="130"
              cy="130"
              r="119"
              strokeDasharray="1 9"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </g>
        ) : (
          <>
            <AnimatePresence initial={false}>
              <motion.g
                key={total}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={fade}
              >
                {Array.from({ length: total }, (_, i) => {
                  const deg = ((i + 0.5) * 360) / total;
                  const start = point(deg, 121);
                  const finish = point(deg, i % 7 ? 125 : 129);
                  return (
                    <line
                      key={i}
                      x1={start.x}
                      y1={start.y}
                      x2={finish.x}
                      y2={finish.y}
                      stroke="var(--ink-muted)"
                      strokeWidth={i % 7 ? 1 : 1.4}
                      opacity=".86"
                    />
                  );
                })}
              </motion.g>
            </AnimatePresence>
            <AnimatePresence initial={false}>
              <motion.g
                key={pregnancy ? 'pregnancy' : 'cycle'}
                initial={reduced ? false : { scale: 0.96, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 1.035, opacity: 0 }}
                transition={spring}
              >
                {bounds.slice(1).map((limit, i) => {
                  const span = limit - bounds[i]!;
                  if (span <= 0) return null;
                  const gap = Math.min(4.8, (span * 120) / total);
                  const a = point((bounds[i]! * 360) / total + gap, 107);
                  const b = point((limit * 360) / total - gap, 107);
                  const d = `M ${a.x} ${a.y} A 107 107 0 ${(span * 360) / total - gap * 2 > 180 ? 1 : 0} 1 ${b.x} ${b.y}`;
                  return (
                    <motion.path
                      key={i}
                      d={d}
                      stroke={palette[i]}
                      strokeLinecap="round"
                      strokeWidth={i === active ? 13 : 10}
                      initial={false}
                      animate={{ opacity: active === i ? 1 : pregnancy ? 0.76 + i * 0.06 : 0.89 }}
                      transition={fade}
                    />
                  );
                })}
              </motion.g>
            </AnimatePresence>
          </>
        )}
        {(cycle || pregnancy) && (
          <motion.g
            className="ring-marker"
            initial={false}
            animate={{ rotate: angle }}
            transition={spring}
          >
            <circle cx="130" cy="130" r="130" fill="none" />
            <circle cx="130" cy="23" r="16" fill={palette[active]} opacity=".22" />
            <circle
              cx="130"
              cy="23"
              r="9"
              stroke="var(--surface)"
              strokeWidth="3.5"
              fill={palette[active]}
            />
          </motion.g>
        )}
      </svg>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={label + caption}
          className="ring-copy"
          initial={reduced ? false : { opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{
            opacity: 0,
            transition: { duration: reduced ? 0 : TIMING.exit, ease: GENTLE_EASE },
          }}
          transition={spring}
        >
          <Icon
            size={23}
            color={cycle || pregnancy ? palette[active] : 'var(--accent-sage)'}
            fill={
              cycle && phase === 'menstrual' && !pregnancy ? 'var(--accent-primary-soft)' : 'none'
            }
          />
          {(cycle || pregnancy) && <span className="ring-number">{label}</span>}
          <span className="ring-phase">{caption}</span>
          <span className="ring-hint">{hint}</span>
          <span className="sr-only">View details</span>
        </motion.span>
      </AnimatePresence>
    </button>
  );
}
