/** Monospace id that may wrap only on underscores, not in the middle of a segment. */
export function IdText({ value }: { value: string }) {
  const parts = value.split("_");
  return (
    <span className="id">
      {parts.map((part, index) => (
        <span key={`${part}-${index}`}>
          {index > 0 ? "_" : null}
          {part}
          {index < parts.length - 1 ? <wbr /> : null}
        </span>
      ))}
    </span>
  );
}
