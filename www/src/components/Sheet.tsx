import { urgentHelp } from '../../../src/domain/safety-rules';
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
import { motion } from 'framer-motion';
import { X, LifeBuoy } from 'lucide-react';
import { useCalmMotion } from '../motion';

export const OpenGuidance = createContext<{ message?: string; status?: string }>({});

export function Sheet({
  title,
  children,
  onClose,
  technical = false,
  help = true,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  technical?: boolean;
  help?: boolean;
}) {
  const { message, status } = useContext(OpenGuidance);
  const warning = useRef<HTMLDivElement>(null);
  const label = useId();
  const side = technical && window.matchMedia('(min-width:600px)').matches;
  const ref = useRef<HTMLDialogElement>(null);
  const { reduced, spring } = useCalmMotion();
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    const node = warning.current;
    if (node) {
      if (ref.current?.contains(document.activeElement)) node.focus({ preventScroll: true });
      node.scrollTop = 0;
      node.closest('.sheet-body')?.scrollTo({ top: 0 });
    }
  }, [message]);
  return (
    <dialog
      ref={ref}
      className={technical ? 'sheet technical' : 'sheet'}
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <motion.section
        initial={reduced ? false : { x: side ? 48 : 0, y: side ? 0 : 20, opacity: 0 }}
        animate={{ x: 0, y: 0, opacity: 1 }}
        transition={spring}
        className="sheet-body"
      >
        <header className="section-head">
          <h2 id={label}>{title}</h2>
          <div className="flex shrink-0">
            {help && <HelpButton />}
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              <X size={21} />
            </button>
          </div>
        </header>
        {help && message && (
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
      </motion.section>
    </dialog>
  );
}

export function HelpButton({ label = false }: { label?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={label ? 'text-btn' : 'icon-btn'}
        aria-label="Get urgent help"
        title="Get urgent help"
        onClick={() => setOpen(true)}
      >
        <LifeBuoy size={20} />
        {label && 'Get urgent help'}
      </button>
      {open && <HelpDialog close={() => setOpen(false)} />}
    </>
  );
}

function HelpDialog({ close }: { close: () => void }) {
  const { message } = useContext(OpenGuidance);
  return (
    <Sheet title="Get urgent help" onClose={close} help={false}>
      <div className="form-stack">
        <Urgent message={message ?? urgentHelp} />
        <p>
          If your baby’s movements have changed, you’re bleeding during pregnancy or you’re leaking
          fluid, call your maternity team now. Don’t wait for a check-in or a reply.
        </p>
        <p>
          If you might hurt yourself or someone else, call local emergency services now. Stay with
          someone you trust if you can.
        </p>
        <p>HerSpace can’t monitor emergencies or call for you.</p>
      </div>
    </Sheet>
  );
}
