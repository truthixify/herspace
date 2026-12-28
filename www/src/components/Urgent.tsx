import { ShieldAlert } from 'lucide-react';

export function Urgent({ message, announce = true }: { message: string; announce?: boolean }) {
  return (
    <div
      className="urgent"
      role={announce ? 'alert' : undefined}
      aria-atomic={announce || undefined}
    >
      <ShieldAlert size={24} />
      <div>
        <strong>Please get urgent help now</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}
