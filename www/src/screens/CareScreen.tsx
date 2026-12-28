import { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { ChevronRight, CupSoda, Flame, Footprints, Moon, Timer, Wind } from 'lucide-react';
import { useApi, type Activity, type State } from '../api';
import { ActivityTimer } from '../components/ActivityTimer';
import { Sprig } from '../components/Botanical';
import { STAGGER_STEP, useCalmMotion } from '../motion';
import '../styles/care.css';

const icons = {
  Warmth: Flame,
  Movement: Footprints,
  Breathing: Wind,
  Rest: Moon,
  Nourishment: CupSoda,
};
interface Props {
  data: State;
  selected?: Activity;
  refresh: () => Promise<void>;
}
export function CareScreen({ data, selected, refresh }: Props) {
  const api = useApi();
  const [activity, setActivity] = useState(selected);
  const [ranked, setRanked] = useState(data.care);
  const [ranking, setRanking] = useState(true);
  const { fade, reduced } = useCalmMotion();
  const mode = data.pregnancy
    ? 'Trimester ' + data.pregnancy.trimester
    : data.cycle
      ? data.cycle.phase + ' phase'
      : 'For you';
  const latest = data.recentSessions.find(
    (s) =>
      data.currentSessionIds.includes(s.id) &&
      s.completed_at &&
      data.care.some((a) => a.id === s.activity_id),
  );
  const current = activity && data.care.find((a) => a.id === activity.id);
  const feedback = data.recentSessions.map((s) => s.id + ':' + s.completed_at).join(',');
  useEffect(() => {
    let active = true;
    setRanking(true);
    api<{ activities: Activity[] }>('relief/catalog')
      .then((result) => {
        if (active) setRanked(result.activities);
      })
      .catch(() => {
        if (active) setRanked(data.care);
      })
      .finally(() => {
        if (active) setRanking(false);
      });
    return () => {
      active = false;
    };
  }, [
    api,
    data.profile.mode,
    data.episode?.id,
    data.episode?.revision,
    data.trackingStatus,
    data.todayLog?.id,
    feedback,
  ]);
  const activities = ranked.filter((a) => data.care.some((allowed) => allowed.id === a.id));
  return (
    <div className="screen care-screen">
      <div className="flow">
        <p className="eyebrow">{mode}</p>
        <h1>Care for you</h1>
        <p>
          {data.pregnancy
            ? 'Small ways to get more comfortable this trimester.'
            : 'Start with what feels comfortable today.'}
        </p>
      </div>
      {latest && (
        <div className="last-care">
          <Sprig />
          <div>
            <p className="eyebrow">Last session</p>
            <h2>{latest.activity_title}</h2>
            <p>
              Pain {latest.pain_before}/10 → {latest.pain_after}/10 ·{' '}
              {latest.helped === 1 ? 'Helped' : latest.helped === -1 ? 'Didn’t help' : 'Unsure'}
            </p>
          </div>
        </div>
      )}
      <section>
        <h2>{data.suggestions.length ? 'Suggested for today' : 'Choose an activity'}</h2>
        <div className="activities" aria-busy={ranking}>
          {activities.map((item, i) => {
            const Icon = icons[item.category];
            const active = data.recentSessions.some(
              (s) =>
                data.currentSessionIds.includes(s.id) &&
                s.activity_id === item.id &&
                !s.completed_at,
            );
            return (
              <motion.button
                key={item.id}
                onClick={() => setActivity(item)}
                initial={reduced ? false : { opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ ...fade, delay: reduced ? 0 : Math.min(5, i) * STAGGER_STEP }}
              >
                <span className={'category ' + item.category}>
                  <Icon size={21} />
                </span>
                <span>
                  <span className="care-title">{item.title}</span>
                  <span className="care-meta">
                    <Timer size={15} />
                    {active ? 'Resume · ' : ''}
                    {item.durationMinutes} min · {item.category}
                  </span>
                </span>
                <ChevronRight size={18} />
              </motion.button>
            );
          })}
        </div>
      </section>
      {current && (
        <ActivityTimer
          key={current.id}
          data={data}
          activity={current}
          close={() => setActivity(undefined)}
          refresh={refresh}
        />
      )}
    </div>
  );
}
