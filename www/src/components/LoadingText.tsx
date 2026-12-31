export function LoadingText({ children }: { children: string }) {
  return (
    <span className="loading-text">
      {children}
      <span className="loading-dots">…</span>
    </span>
  );
}
