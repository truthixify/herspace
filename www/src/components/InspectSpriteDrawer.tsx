import { useState, useEffect } from 'react';
import { api, errorMessage, type Inspection } from '../api';
import { Sheet } from './Sheet';

export function InspectSpriteDrawer({ close }: { close: () => void }) {
  const [data, setData] = useState<Inspection>();
  const [error, setError] = useState('');
  useEffect(() => {
    void api<Inspection>('sprite/inspect')
      .then(setData)
      .catch((e) => setError(errorMessage(e)));
  }, []);
  return (
    <Sheet title="Inspect Sprite" onClose={close} technical>
      {data ? (
        <div className="flow">
          <strong>
            {data.mode === 'preview' ? 'Local Preview Connectors' : 'Live Fly Sprite'}
          </strong>
          <p>{data.spriteHost}</p>
          <p>{data.dbPath}</p>
          <p>
            {data.zeroKeysVerified
              ? 'No provider key names detected'
              : 'Provider key names detected'}
          </p>
        </div>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <p role="status">Checking service…</p>
      )}
    </Sheet>
  );
}
