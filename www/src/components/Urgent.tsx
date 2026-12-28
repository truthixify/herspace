import { ShieldAlert } from 'lucide-react';
export function Urgent({ message }: { message: string }) {
  return (
    <div className="urgent" role="alert">
      <ShieldAlert size={24} />
      <div>
        <strong>Please get urgent help now</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}
