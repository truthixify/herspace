import type { CareClock } from '../careClock';
import { Fragment, useState, useEffect, useContext } from 'react';
import { PendingTracking } from '../native/drafts';
import { motion } from 'framer-motion';
import { ChevronRight, CupSoda, Flame, Footprints, Moon, Timer, Wind } from 'lucide-react';
import { useApi, type Activity, type State, type Safety } from '../api';
import { ActivityTimer, outcome } from '../components/ActivityTimer';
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
  reviewPatterns: () => void;
  clock: CareClock;
  data: State;
  selected?: Activity;
  warn: (safety: Safety) => void;
  refresh: () => Promise<void>;
}
export function CareScreen({ reviewPatterns, data, selected, refresh, warn, clock }: Props) {
  const api = useApi();
  const pendingContext = useContext(PendingTracking);
  const [activity, setActivity] = useState(selected);
  const [review, showReview] = useState(false);
  const ongoing = data.activeCare;
  const activeChoice = ongoing?.eligible
    ? data.care.find((a) => a.id === ongoing.session.activity_id)
    : undefined;
  const [quickOnly, setQuickOnly] = useState(false);
  const [ranked, setRanked] = useState(data.care);
  const [ranking, setRanking] = useState(true);
  const { fade, reduced } = useCalmMotion();
  const mode = data.pregnancy
    ? 'Trimester ' + data.pregnancy.trimester
    : data.cycle
      ? data.cycle.phase + ' phase'
      : null;
  const latest = data.recentSessions.find(
    (s) =>
      data.currentSessionIds.includes(s.id) &&
      s.completed_at &&
      data.care.some((a) => a.id === s.activity_id),
  );
  const current = activity && data.care.find((a) => a.id === activity.id);
  const feedback = JSON.stringify(data.care.map((a) => [a.id, a.reason, a.outcomeId, a.lastId]));
  useEffect(() => {
    if (pendingContext) {
      setRanking(false);
      return;
    }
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
    pendingContext,
    data.profile.mode,
    data.episode?.id,
    data.episode?.revision,
    data.trackingStatus,
    data.cycleEnabled,
    data.currentOrRecentPregnancy,
    data.todayLog?.id,
    feedback,
  ]);
  const activities = (ranking || pendingContext ? data.care : ranked).flatMap((a) =>
    data.care.filter((allowed) => allowed.id === a.id),
  );
  const suggestedIds = new Set(data.suggestions.map((item) => item.id));
  const hasQuick = activities.some((item) => item.durationMinutes <= 5);
  const filterActive = quickOnly && hasQuick;
  const visible = filterActive
    ? activities.filter((item) => item.durationMinutes <= 5)
    : activities;
  const suggested = visible.filter((item) => suggestedIds.has(item.id));
  const more = visible.filter((item) => !suggestedIds.has(item.id));
  return (
    <div className="screen care-screen">
      <div className="flow">
        {mode && <p className="eyebrow">{mode}</p>}
        <h1>Care for you</h1>
      </div>
      {ongoing && (
        <section className="last-care">
          <Sprig />
          <div>
            <p className="eyebrow">Unfinished session</p>
            <h2>
              {ongoing.eligible ? ongoing.session.activity_title : 'Your tracking settings changed'}
            </h2>
            <p>
              {!ongoing.eligible
                ? 'Review your last session first.'
                : !ongoing.timer.here
                  ? 'Open on another device'
                  : ongoing.timer.state === 'stopped'
                    ? 'Ready for feedback'
                    : ongoing.timer.state === 'paused'
                      ? 'Paused'
                      : 'Timer started'}
            </p>
            <button
              className="text-btn"
              onClick={() => {
                setActivity(activeChoice);
                showReview(true);
              }}
            >
              Review session
            </button>
          </div>
        </section>
      )}
      {latest && (
        <div className="last-care">
          <Sprig />
          <div>
            <p className="eyebrow">Last session</p>
            <h2>{latest.activity_title}</h2>
            <p>{outcome(latest)}</p>
          </div>
        </div>
      )}
      {data.recentSessions.some((s) => s.completed_at && data.currentSessionIds.includes(s.id)) &&
        !['quiet', 'paused', 'beyond-range'].includes(data.trackingStatus) && (
          <button className="text-btn" onClick={reviewPatterns}>
            Review my patterns <ChevronRight size={17} />
          </button>
        )}
      <section>
        {hasQuick && activities.some((item) => item.durationMinutes > 5) && (
          <div className="segments care-length" role="group" aria-label="Activity duration">
            <button type="button" aria-pressed={!filterActive} onClick={() => setQuickOnly(false)}>
              All activities
            </button>
            <button type="button" aria-pressed={filterActive} onClick={() => setQuickOnly(true)}>
              5 min or less
            </button>
          </div>
        )}
        <h2>{suggested.length ? 'Suggested for today' : 'Choose an activity'}</h2>
        {!activities.length && !ranking && !data.safetyNotice && (
          <p className="muted">No activities available right now.</p>
        )}
        <div className="activities" aria-busy={ranking}>
          {[...suggested, ...more].map((item, i) => {
            const Icon = icons[item.category];
            const active = activeChoice?.id === item.id;
            return (
              <Fragment key={item.id}>
                {i > 0 && i === suggested.length && <h2>More activities</h2>}
                <motion.button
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
                    {item.feedback !== null && (
                      <small className="care-meta">
                        {item.feedback === -1
                          ? 'You reported this didn’t help, so it’s lower here.'
                          : item.feedback === 1
                            ? 'You reported this helped before.'
                            : 'You were unsure last time you rated this.'}
                      </small>
                    )}
                  </span>
                  <ChevronRight size={18} />
                </motion.button>
              </Fragment>
            );
          })}
        </div>
      </section>
      {(current || review) && (
        <ActivityTimer
          key={current?.id ?? 'review'}
          clock={clock}
          warn={warn}
          data={data}
          activity={current}
          close={() => {
            setActivity(undefined);
            showReview(false);
          }}
          refresh={refresh}
        />
      )}
    </div>
  );
}
