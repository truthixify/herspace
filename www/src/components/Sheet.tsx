import { urgentHelp, urgentHelpDetails } from '../../../src/domain/safety-rules';
import { Urgent } from './Urgent';
import {
  createContext,
  useContext,
  useState,
  useLayoutEffect,
  useId,
  useRef,
  type ReactNode,
} from 'react';
import { domAnimation, LazyMotion, m } from 'framer-motion';
import { ArrowLeft, X } from 'lucide-react';
import { useCalmMotion } from '../motion';

export const OpenGuidance = createContext<{
  message?: string;
  status?: string;
  revision?: string | number;
}>({});

export function Sheet({
  title,
  children,
  onClose,
  technical = false,
  wide = false,
  back,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  technical?: boolean;
  wide?: boolean;
  back?: { label: string; action: () => void };
}) {
  const { message, status, revision } = useContext(OpenGuidance);
  const warning = useRef<HTMLDivElement>(null);
  const label = useId();
  const side = technical && window.matchMedia('(min-width:600px)').matches;
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLElement>(null);
  const { reduced, spring } = useCalmMotion();
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    const header = heading.current!;
    const section = header.parentElement!;
    const measure = () => {
      const inset = getComputedStyle(header).position === 'sticky' ? header.offsetHeight : 0;
      section.style.scrollPaddingTop = inset + 'px';
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(header);
    return () => {
      observer?.disconnect();
      node.close();
    };
  }, []);
  useLayoutEffect(() => {
    const node = warning.current;
    if (node) {
      if (ref.current?.contains(document.activeElement)) node.focus({ preventScroll: true });
      node.scrollTop = 0;
      node.closest('.sheet-body')?.scrollTo({ top: 0 });
    }
  }, [message, revision]);
  return (
    <dialog
      ref={ref}
      className={technical ? 'sheet technical' : wide ? 'sheet sheet-wide' : 'sheet'}
      aria-labelledby={label}
      onCancel={(event) => {
        // Cancelling a file picker also sends a cancel event through its parent dialog.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        event.stopPropagation();
        if (back) back.action();
        else onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <LazyMotion features={domAnimation}>
        <m.section
          initial={reduced ? false : { x: side ? 48 : 0, y: side ? 0 : 20, opacity: 0 }}
          animate={{ x: 0, y: 0, opacity: 1 }}
          transition={spring}
          className="sheet-body"
        >
          <header className="section-head" ref={heading}>
            {back && (
              <button
                type="button"
                className="icon-btn sheet-back"
                onClick={back.action}
                aria-label={back.label}
              >
                <ArrowLeft size={20} />
              </button>
            )}
            <h2 id={label}>{title}</h2>
            <div className="flex shrink-0">
              <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
                <X size={21} />
              </button>
            </div>
          </header>
          {message && (
            <div
              ref={warning}
              tabIndex={0}
              role="region"
              aria-label="Urgent guidance"
              className="check-warning"
            >
              <Urgent message={message} />
              {status && <p role="status">{status}</p>}
            </div>
          )}
          {children}
        </m.section>
      </LazyMotion>
    </dialog>
  );
}

export function HelpDialog({ close, support }: { close: () => void; support?: ReactNode }) {
  const { message } = useContext(OpenGuidance);
  const [expanded, expand] = useState(false);
  return (
    <Sheet title="Get urgent help" onClose={close}>
      <div className="form-stack">
        {!message && <Urgent message={urgentHelp} />}
        {urgentHelpDetails.map((text) => (
          <p key={text}>{text}</p>
        ))}
        {support && (
          <details className="app-support" onToggle={(event) => expand(event.currentTarget.open)}>
            <summary>App support</summary>
            {expanded && support}
          </details>
        )}
      </div>
    </Sheet>
  );
}
