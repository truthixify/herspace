import { useLayoutEffect, useId, useRef, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { X } from 'lucide-react';
import { useCalmMotion } from '../motion';

export function Sheet({
  title,
  children,
  onClose,
  technical = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  technical?: boolean;
}) {
  const label = useId();
  const side = technical && window.matchMedia('(min-width:600px)').matches;
  const ref = useRef<HTMLDialogElement>(null);
  const { reduced, spring } = useCalmMotion();
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={technical ? 'sheet technical' : 'sheet'}
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault();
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
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={21} />
          </button>
        </header>
        {children}
      </motion.section>
    </dialog>
  );
}
