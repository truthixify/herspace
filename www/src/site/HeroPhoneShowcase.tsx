import { memo, useState, type KeyboardEvent } from 'react';
import {
  AudioLines,
  BatteryFull,
  CirclePlus,
  Droplet,
  Flower2,
  Heart,
  Leaf,
  LockKeyhole,
  Signal,
  Smile,
  Sprout,
  SunMedium,
  Wifi,
  Wind,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { Mark, Sprig } from '../components/Botanical';
import { useCalmMotion } from '../motion';
import { Herbarium } from './Herbarium';

const Surround = memo(Herbarium);
const scenes = [
  {
    name: 'Cycle',
    icon: Flower2,
    label: __HERSPACE_DEV__
      ? 'Day 2 of the cycle.'
      : 'An example of the cycle ring and daily check-in.',
  },
  {
    name: 'Friend',
    icon: AudioLines,
    label: 'An example of looking back at past notes about cramps.',
  },
  {
    name: 'Care',
    icon: Heart,
    label: 'An example of a quiet two-minute breathing activity with a timer.',
  },
  {
    name: 'Pregnancy',
    icon: Sprout,
    label: __HERSPACE_DEV__
      ? 'Week 18 of pregnancy.'
      : 'An example of the pregnancy ring and questions for a visit.',
  },
];
function Day({ pregnancy }: { pregnancy: boolean }) {
  const days = pregnancy ? 40 : 28;
  const arcs = pregnancy ? [32, 35, 33] : [18, 29, 12, 41];
  const colors = [
    'var(--accent-primary)',
    'var(--accent-sage)',
    'var(--accent-amber)',
    'var(--accent-luteal)',
  ];
  const current = pregnancy ? 18 : 2;
  return (
    <>
      <div className="scene-greeting">
        Good
        <br />
        <i>morning.</i>
      </div>
      <div className="scene-ring">
        <svg viewBox="0 0 212 212" fill="none">
          <circle cx="106" cy="106" r="79" fill="var(--surface)" />
          {Array.from({ length: days }, (_, i) => (
            <path
              key={i}
              transform={`rotate(${((i + 0.5) * 360) / days} 106 106)`}
              d={i % 7 ? 'M106 5v4' : 'M106 2v7'}
              stroke="var(--ink-muted)"
            />
          ))}
          {arcs.map((percent, j) => (
            <circle
              key={j}
              pathLength="100"
              cx="106"
              cy="106"
              r="86"
              strokeWidth={pregnancy ? 10 : j === 0 ? 11 : 8}
              strokeLinecap="round"
              transform="rotate(-90 106 106)"
              strokeDasharray={`${percent - 2.9} ${100 - percent + 2.9}`}
              strokeDashoffset={-1.45 - arcs.slice(0, j).reduce((n, x) => n + x, 0)}
              stroke={pregnancy ? colors[1] : colors[j]}
              opacity={pregnancy && j !== 1 ? 0.65 : 1}
            />
          ))}
          <circle
            cx="106"
            cy="20"
            r="8.5"
            transform={`rotate(${((current - 0.5) * 360) / days} 106 106)`}
            stroke="var(--surface)"
            strokeWidth="3.5"
            fill={pregnancy ? colors[1] : colors[0]}
          />
        </svg>
        {pregnancy ? <Sprout size={20} /> : <Droplet size={19} />}
        <strong>
          {__HERSPACE_DEV__ ? (pregnancy ? 'Week 18' : 'Day 2') : pregnancy ? 'Weeks' : 'Cycle'}
        </strong>
        <span>{pregnancy ? 'Your trimester' : 'Your phases'}</span>
      </div>
      <div className="scene-entry">
        {pregnancy ? <Leaf size={20} /> : <Smile size={21} />}
        <div>
          <b>{pregnancy ? 'My next visit' : 'Today’s check-in'}</b>
          <span>{pregnancy ? 'Plan my questions' : 'Mood · Symptoms'}</span>
        </div>
        <CirclePlus size={16} />
      </div>
    </>
  );
}
function Friend() {
  return (
    <>
      <div className="scene-greeting">
        A little
        <br />
        <i>conversation.</i>
      </div>
      <div className="scene-audio">
        {Array.from({ length: 33 }, (_, i) => (
          <b
            key={i}
            style={{ height: Math.abs(Math.sin(i * 0.36) * Math.cos(i * 1.65)) * 47 + 7 }}
          />
        ))}
      </div>
      <div className="scene-question">Ask about past cramps</div>
      <div className="scene-answer">Look back at what helped and when.</div>
      <div className="scene-source">
        <Heart size={14} /> From your own notes
      </div>
    </>
  );
}
function Care() {
  return (
    <>
      <div className="scene-greeting">
        A moment
        <br />
        <i>to breathe.</i>
      </div>
      <div className="scene-breath">
        <Wind size={24} />
        <strong>01:48</strong>
        <span>Breathe out</span>
      </div>
      <div className="scene-entry">
        <Leaf size={20} />
        <div>
          <b>Slow breathing</b>
          <span>2 minutes · Seated</span>
        </div>
      </div>
    </>
  );
}

export function HeroPhoneShowcase() {
  const [scene, choose] = useState(0);
  const { reduced, fade } = useCalmMotion();
  const selected = scenes[scene]!;
  function key(event: KeyboardEvent<HTMLButtonElement>) {
    const next: Record<string, number> = {
      ArrowRight: (scene + 1) % scenes.length,
      ArrowLeft: (scene + scenes.length - 1) % scenes.length,
      Home: 0,
      End: scenes.length - 1,
    };
    const index = next[event.key];
    if (index === undefined) return;
    event.preventDefault();
    choose(index);
    document.getElementById('scene-' + index)?.focus();
  }
  return (
    <figure className="showcase" aria-label="Example phone screens">
      <div className="scene-art" id="example" role="tabpanel" aria-labelledby={'scene-' + scene}>
        <Surround />
        <div className="case-metal" aria-hidden="true">
          <div className="scene-screen">
            <div className="scene-status">
              <b>9:41</b>
              <span />
              <Signal size={12} />
              <Wifi size={12} />
              <BatteryFull size={15} />
            </div>
            <div className="scene-brand">
              <Mark /> HerSpace
              <LockKeyhole size={14} />
            </div>
            <motion.div
              className="scene-panel"
              key={scene}
              initial={reduced ? false : { opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={fade}
            >
              {scene === 1 ? <Friend /> : scene === 2 ? <Care /> : <Day pregnancy={scene === 3} />}
              <Sprig className="scene-decoration" />
            </motion.div>
            <div className="scene-footer">
              {[SunMedium, AudioLines, Heart, LockKeyhole].map((Icon, i) => (
                <Icon
                  key={i}
                  size={16}
                  color={
                    (scene === 3 ? 0 : scene) === i ? 'var(--action-text)' : 'var(--ink-secondary)'
                  }
                />
              ))}
            </div>
          </div>
        </div>
        <span className="sr-only" aria-live="polite">
          {selected.label}
        </span>
      </div>
      <figcaption>Illustrative example</figcaption>
      <div className="scene-switch" role="tablist" aria-label="Phone examples">
        {scenes.map(({ name, icon: Icon }, i) => (
          <button
            type="button"
            role="tab"
            id={'scene-' + i}
            key={i}
            aria-selected={scene === i}
            tabIndex={scene === i ? 0 : -1}
            aria-controls="example"
            onClick={() => choose(i)}
            onKeyDown={key}
          >
            <Icon size={16} />
            {name}
          </button>
        ))}
      </div>
    </figure>
  );
}
