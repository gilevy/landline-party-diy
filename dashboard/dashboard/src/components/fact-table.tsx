import { TextWithIds } from "./text-with-ids";

export function FactTable({ caption, rows }: { caption: string; rows: { label: string; value: string }[] }) {
  return (
    <div className="fact-wrap">
      <table className="fact-table">
        <caption className="sr-only">{caption}</caption>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td>
                <TextWithIds text={row.value} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function yesNo(value: boolean): "Yes" | "No" {
  return value ? "Yes" : "No";
}
