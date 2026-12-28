export function Mark() {
  return (
    <svg viewBox="0 0 56 50" width="29" height="28" className="wordmark-flower" aria-hidden="true">
      <path fill="currentColor" d="M28 36C15 22 18 12 28 0c10 12 13 22 0 36" />
      <path
        fill="currentColor"
        d="M24 39C9 37 4 26 4 11c10 2 13 6 14 12q1 8 6 16m8 0c15-2 20-13 20-28-10 2-13 6-14 12q-1 8-6 16"
      />
      <path fill="var(--accent-sage)" d="M11 41q17 7 34 0-17 12-34 0" />
    </svg>
  );
}

function Leaf({
  x,
  y,
  angle,
  scale = 1,
  mirror = false,
}: {
  x: number;
  y: number;
  angle: number;
  scale?: number;
  mirror?: boolean;
}) {
  return (
    <g
      transform={`translate(${x},${y}) rotate(${angle}) scale(${mirror ? -scale : scale},${scale})`}
    >
      <path d="M0 0C-3-31 16-61 65-73C47-55 52-15 0 0Z" fill="currentColor" fillOpacity=".5" />
      <path
        d="M-4 10Q9-38 59-69M7-14Q20-16 35-27M15-29Q16-44 27-53M23-38Q32-41 45-50M4-9Q2-22 10-36"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </g>
  );
}
export function Sprig({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 180 274" fill="none" className={className} aria-hidden="true">
      <path
        d="M44 270C116 206 83 125 56 64M78 220Q45 205 35 167M93 159Q121 129 123 98M83 139Q66 132 51 117"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <Leaf x={56} y={64} angle={-74} scale={0.73} />
      <Leaf x={68} y={91} angle={-21} scale={0.67} />
      <Leaf x={55} y={121} angle={-83} scale={0.66} />
      <Leaf x={122} y={99} angle={-23} scale={0.83} />
      <Leaf x={104} y={144} angle={19} scale={0.78} />
      <Leaf x={36} y={172} angle={-66} scale={0.77} />
      <Leaf x={82} y={199} angle={-56} scale={0.66} />
      <Leaf x={89} y={201} angle={14} scale={0.95} />
      <Leaf x={69} y={238} angle={33} scale={0.77} />
    </svg>
  );
}

export function Blossom({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" className={className} aria-hidden="true">
      <g transform="translate(60 60)" fill="currentColor">
        {Array.from({ length: 8 }, (_, i) => (
          <g key={i} transform={`rotate(${i * 45}) scale(${i % 2 ? 0.85 : 1})`}>
            <path
              d="M1 4C-7-2-31-42-18-49C-11-53-10-61 1-53C9-57 19-50 18-41Q14-15 1 4"
              opacity={i % 2 ? 0.5 : 0.78}
            />
            <path
              d="M1-8L0-41M-1-13Q-4-31-10-38M4-17Q5-29 10-37"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.1"
              opacity=".85"
            />
          </g>
        ))}
        <circle r="12.5" fill="var(--ink-secondary)" />
        {Array.from({ length: 18 }, (_, i) => (
          <circle
            key={i}
            r="1.9"
            transform={`rotate(${20 * i})`}
            cy={i % 2 ? -14 : -17}
            fill="var(--ink-secondary)"
          />
        ))}
        <circle r="7.5" fill="var(--accent-amber)" />
      </g>
    </svg>
  );
}

export function Garden() {
  return (
    <div className="garden" aria-hidden="true">
      <div className="garden-branch">
        <Sprig />
        <Sprig />
        <Blossom />
      </div>
      <div className="garden-branch">
        <Sprig />
        <Sprig />
        <Blossom />
      </div>
    </div>
  );
}
