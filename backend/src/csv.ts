/**
 * Minimal CSV encoder for the export routes.
 *
 * Cells that begin with a spreadsheet formula character are prefixed with an
 * apostrophe: titles and URLs come from third-party product pages, and a
 * downloaded sheet must never execute them.
 */
type Cell = string | number | boolean | null | undefined;

export function csvCell(value: Cell): string {
  let text = value === null || value === undefined ? "" : String(value);
  // leading whitespace is ignored by spreadsheet parsers, so check past it
  if (typeof value === "string" && /^\s*[=+\-@]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(
  headers: readonly string[],
  rows: readonly (readonly Cell[])[],
): string {
  return (
    [headers, ...rows]
      .map((row) => row.map(csvCell).join(","))
      .join("\r\n") + "\r\n"
  );
}

/**
 * Parse CSV text into rows of raw cells (RFC 4180: quoted cells, doubled
 * quotes inside quotes, CRLF or LF line breaks). A UTF-8 BOM is dropped and
 * lines with no non-empty cell are ignored. Cell values are not trimmed or
 * validated here — the import route does that per column.
 */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.some((value) => value.trim() !== "")) rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === "") {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRow();
    } else {
      cell += ch;
    }
  }
  // last line without a trailing newline
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}
