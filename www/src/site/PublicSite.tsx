import { useState, useRef, useEffect } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Leaf,
  LockKeyhole,
  Menu,
  Moon,
  Smartphone,
  Sun,
  X,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { Mark } from '../components/Botanical';
import { useTheme } from '../hooks/useTheme';
import { useCalmMotion } from '../motion';
import { HeroPhoneShowcase } from './HeroPhoneShowcase';
import { DownloadPage } from './Download';
import architecture from '../../../docs/images/herspace-architecture.svg';
import './site.css';

const links = [
  ['/how-it-works', 'How it works'],
  ['/privacy', 'Privacy'],
  ['/download', 'Download'],
] as const;

function Brand() {
  return (
    <a className="wordmark" href="/" aria-label="HerSpace home">
      <Mark />
      HerSpace
    </a>
  );
}
function Header() {
  const { dark, setDark } = useTheme();
  const [expanded, toggle] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <header
      className="site-bar"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && expanded) {
          toggle(false);
          trigger.current?.focus();
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) toggle(false);
      }}
    >
      <Brand />
      <button
        aria-controls="site-links"
        aria-expanded={expanded}
        className="icon-btn site-menu"
        onClick={() => toggle(!expanded)}
        ref={trigger}
        aria-label={expanded ? 'Close navigation' : 'Open navigation'}
      >
        {expanded ? <X size={21} /> : <Menu size={21} />}
      </button>
      <nav aria-label="Main" id="site-links" data-open={expanded}>
        {links.map(([path, label]) => (
          <a
            key={path}
            href={path}
            aria-current={location.pathname.replace(/\/$/, '') === path ? 'page' : undefined}
          >
            {label}
          </a>
        ))}
      </nav>
      <div className="site-actions">
        <button
          className="icon-btn"
          onClick={() => setDark(!dark)}
          aria-label={dark ? 'Use light theme' : 'Use evening dark theme'}
        >
          {dark ? <Sun size={19} /> : <Moon size={19} />}
        </button>
        <a href="/app" className="site-open">
          Open app <ArrowUpRight size={16} />
        </a>
      </div>
    </header>
  );
}

function Home() {
  const { reduced, fade } = useCalmMotion();
  return (
    <>
      <section className="hero">
        <motion.div
          className="hero-copy"
          initial={reduced ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={fade}
        >
          <span className="site-kicker">Cycle, pregnancy &amp; everyday care</span>
          <h1>
            Her whole rhythm.
            <br />
            Her own{' '}
            <i>
              private
              <br className="hero-break" /> computer.
            </i>
          </h1>
          <p>
            Track how you feel, remember what helped and bring a clear history to your next
            appointment. All in a space of your own.
          </p>
          <div className="hero-buttons">
            <a href="/app" className="primary">
              Open web app <ArrowUpRight size={18} />
            </a>
            <a href="/download" className="secondary">
              <Smartphone size={17} />
              Get mobile app
            </a>
          </div>
          <small>
            <LockKeyhole size={14} /> Local preview · Use fictional details only
          </small>
        </motion.div>
        <HeroPhoneShowcase />
      </section>
      <section className="day-notes">
        <div>
          <span className="site-kicker">From one day to the next</span>
          <h2>
            What helped <i>last time?</i>
          </h2>
          <p>
            Amara has cramps again. Here’s how a few notes from her last cycle can help her decide
            what to do today.
          </p>
          <a className="site-link" href="/how-it-works">
            Follow a check-in <ArrowRight size={17} />
          </a>
        </div>
        <ol>
          <li>
            <time>Nov 28</time>
            <div>
              <strong>“My back hurts today.”</strong>
              <p>She rates the pain and picks a short rest.</p>
            </div>
          </li>
          <li>
            <time>Later</time>
            <div>
              <strong>“Rest helped a little.”</strong>
              <p>She adds how she felt afterward.</p>
            </div>
          </li>
          <li>
            <time>Today</time>
            <div>
              <strong>“I’ll mention it at my visit.”</strong>
              <p>She reviews the dates before saving a visit brief.</p>
            </div>
          </li>
        </ol>
      </section>
      <section className="site-line">
        <h2>Who sees your notes?</h2>
        <div>
          <p>
            In a personal space, your history lives on a private computer called a Sprite. You
            choose separately whether to send a recording, store a file or let a service recall past
            patterns.
          </p>
          <a href="/privacy" className="site-link">
            Explore privacy choices <ArrowRight size={17} />
          </a>
        </div>
      </section>
    </>
  );
}

function Recipients() {
  return (
    <section className="site-line">
      <h2>Optional connections</h2>
      <div>
        <p>
          All of these connections are simulated here. A live connector would keep credentials
          outside your space while sending the information you approve.
        </p>
        <dl className="destinations">
          <dt>Box</dt>
          <dd>
            Selected files, filenames and visit briefs. The account permission covers the whole Box
            drive. HerSpace limits its use to designated folders. Remove originals yourself in Box.
          </dd>
          <dt>Deepgram</dt>
          <dd>
            Audio you submit for transcription and reply text you choose to hear. Text check-ins
            work without it.
          </dd>
          <dt>Pinecone</dt>
          <dd>
            New symptoms, care outcomes, excerpts and searches for past patterns. Including reviewed
            results requires another choice.
          </dd>
          <dt>Language model</dt>
          <dd>
            Your message, recent context and care options for choosing a reply. The named provider
            needs approval first. Sharing reviewed results is a separate choice.
          </dd>
          <dt>WorkOS</dt>
          <dd>
            Optional action names and times for an activity record. Identity verification is handled
            separately.
          </dd>
        </dl>
      </div>
    </section>
  );
}
function Limits() {
  return (
    <section className="site-line">
      <h2>When you need help</h2>
      <div>
        <p>
          HerSpace helps you track and prepare for a visit. It cannot diagnose, prescribe or monitor
          you for emergencies. A warning can be missed.
        </p>
        <p>
          <strong>
            For a possible emergency, contact local emergency services or your maternity team
            immediately.
          </strong>{' '}
          You don’t need to wait for a reply or save an entry.
        </p>
        <p>
          For a technical problem in this preview, give the person who set it up the error reference
          alone. Keep names, records, screenshots and sign-in details private.
        </p>
      </div>
    </section>
  );
}
function How() {
  return (
    <>
      <header className="page-intro">
        <span className="site-kicker">How it works</span>
        <h1>
          Where a <i>check-in</i> goes.
        </h1>
        <p>
          Imagine recording a sore back on the second day of your period. Here’s what happens to
          that note in a personal space. The local preview simulates this trip.
        </p>
      </header>
      <section className="journey">
        <img
          width="560"
          height="475"
          src={architecture}
          alt="A phone exchanges entries with one private Fly.io Sprite. Optional services receive only the approved fields described below."
        />
        <ol>
          <li>
            <h2>On your phone</h2>
            <p>
              The open app checks for warning signs immediately. In the browser, an unsent form
              stays in the open tab. Keep the tab open until the save succeeds.
            </p>
          </li>
          <li>
            <h2>In your space</h2>
            <p>
              A paired phone sends your note to its own Sprite. It records the entry in a local
              SQLite database, updates your history and works out when to follow up.
            </p>
          </li>
          <li>
            <h2>When you choose to share</h2>
            <p>
              For example, if you enable memory, Pinecone can help find related notes later. You can
              still read the original entry with every optional connection off.
            </p>
          </li>
        </ol>
      </section>
      <section className="site-line">
        <h2>While the service sleeps</h2>
        <div>
          <p>
            New saves, replies and reminder changes may have to wait for the Sprite to wake. Check
            the last sync and retry a failed save. A browser reminder depends on an open tab. A
            schedule alone cannot guarantee an alert.
          </p>
          <a href="/privacy" className="site-link">
            What stays private <ArrowRight size={17} />
          </a>
        </div>
      </section>
      <Recipients />
      <Limits />
    </>
  );
}
function Privacy() {
  return (
    <>
      <header className="page-intro">
        <span className="site-kicker">Privacy</span>
        <h1>
          Your history. <i>Your choices.</i>
        </h1>
        <p>
          This local preview is for fictional data. Personal enrollment is closed. No real providers
          are connected here.
        </p>
      </header>
      <section className="site-line">
        <h2>Today’s preview</h2>
        <div>
          <p>
            The phone illustration on this site uses prepared examples. It never reads a personal
            account. A guided sample in the companion lasts up to 30 minutes and can be reset or
            closed.
          </p>
          <p>
            Editable development profiles and paired test accounts can persist in a database on the
            computer running the preview. Anyone using its fictional sign-in can select those test
            identities. Keep real details out.
          </p>
        </div>
      </section>
      <section className="site-line">
        <h2>A personal account</h2>
        <div>
          <p>
            After identity verification, a routing service connects paired devices to one private
            Sprite. It keeps device names, session checks and routing details separately from health
            records. A personal service requires a reviewed identity provider and a published
            support period.
          </p>
          <p>
            Lock your device and sign out on shared screens. Removing a device ends server access.
            An offline device can clear local information only after it reconnects. Secure any files
            you download separately.
          </p>
        </div>
      </section>
      <Recipients />
      <section className="site-line">
        <h2>Changing your mind</h2>
        <div>
          <p>
            Optional sharing starts off for paired accounts. Withdrawing permission stops future
            transfers and recall. Request cleanup separately for copies already sent. Provider
            retention and removal terms need review before live use.
          </p>
          <p>
            The paired preview service supports text and JSON exports after verification. A link
            expires at the first completed transfer or after 24 hours. Downloaded files and Box
            originals remain under your control.
          </p>
          <p>
            Removing an entry stops it returning on sync. Closing an account ends all its sessions
            and stops ordinary reminders. Keep the receipt ID to check progress after verifying
            again.
          </p>
          <p>
            The proposed deadlines are 24 hours for active storage and 30 days for recovery copies.
            The preview can test restored records and report outstanding work. It cannot confirm
            erasure by an external provider.
          </p>
        </div>
      </section>
      <Limits />
    </>
  );
}
const routes: Record<string, { title: string; Page: () => React.JSX.Element }> = {
  '/': { title: 'Cycle, pregnancy and everyday care', Page: Home },
  '/how-it-works': { title: 'How it works', Page: How },
  '/privacy': { title: 'Privacy', Page: Privacy },
  '/download': { title: 'Download', Page: DownloadPage },
};
export default function PublicSite() {
  const current = routes[location.pathname.replace(/\/$/, '') || '/'];
  const Page = current?.Page;
  useEffect(() => {
    document.title = 'HerSpace · ' + (current?.title ?? 'Page unavailable');
  }, [current]);
  return (
    <div className="site-wrap">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Header />
      <main id="main">
        {Page ? (
          <Page />
        ) : (
          <header className="page-intro">
            <h1>This page isn’t here.</h1>
            <a href="/" className="site-link">
              Go to HerSpace <ArrowRight size={18} />
            </a>
          </header>
        )}
      </main>
      <footer className="site-bottom">
        <Brand />
        <nav aria-label="Footer">
          {links.map(([path, label]) => (
            <a key={path} href={path}>
              {label}
            </a>
          ))}
        </nav>
        <small>
          <Leaf size={15} /> Fictional examples only
        </small>
      </footer>
    </div>
  );
}
