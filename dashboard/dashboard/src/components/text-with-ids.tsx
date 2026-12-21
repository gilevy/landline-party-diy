import { IdText } from "./id-text";

const TOKEN = /([a-z][a-z0-9]*(?:_[a-z0-9]+)+)/g;

export function TextWithIds({ text }: { text: string }) {
  const parts = text.split(TOKEN);
  return (
    <>
      {parts.map((part, index) =>
        part.includes("_") ? <IdText key={`${part}-${index}`} value={part} /> : <span key={index}>{part}</span>,
      )}
    </>
  );
}
