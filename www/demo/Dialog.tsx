import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Dialog({
  title,
  close,
  children,
  film = false,
}: {
  title: string;
  close: () => void;
  children?: ReactNode;
  film?: boolean;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="dialog-title"
      className={film ? 'film' : ''}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <section>
        <header>
          <h2 id="dialog-title">{title}</h2>
          <button className="close" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        {film ? (
          <video
            ref={video}
            playsInline
            controls
            autoPlay
            poster="/demo/cover.jpg"
            src="/demo/film.mp4"
          >
            <track kind="captions" label="English" srcLang="en" src="/demo/film.vtt" default />
          </video>
        ) : (
          children
        )}
        {film && (
          <div className="chapters" role="group" aria-label="Film chapters">
            {(
              [
                [0, 'Intro'],
                [16, 'Period'],
                [57, 'Pregnancy'],
                [109, 'Homegirl'],
                [135, 'Fly Sprite'],
                [148, 'Box'],
              ] as const
            ).map(([seconds, name]) => (
              <button
                key={seconds}
                onClick={() => {
                  const player = video.current;
                  if (player) {
                    player.currentTime = seconds;
                    player.play().catch(() => {});
                  }
                }}
              >
                <span>
                  {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
                </span>
                {name}
              </button>
            ))}
          </div>
        )}
        {film && (
          <a className="direct" href="/demo/film.mp4">
            Open video directly
          </a>
        )}
      </section>
    </dialog>
  );
}
