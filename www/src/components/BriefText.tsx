export function BriefText({ text }: { text: string }) {
  return (
    <div className="brief-text">
      {text.split(/\r?\n/).map((line, i) => {
        if (!line.trim()) return null;
        if (line.startsWith('## ')) return <h3 key={i}>{line.slice(3)}</h3>;
        if (line.startsWith('# ')) return <h2 key={i}>{line.slice(2)}</h2>;
        return <p key={i}>{line.replace(/^- /, '• ').replace(/\\([\\`*_{}\[\]<>~|&])/g, '$1')}</p>;
      })}
    </div>
  );
}
