// How crucible prints. In a terminal it adds colour, symbols and layout; in a
// pipe it prints plain lines, so the agents driving a run and the tests can
// read them. NO_COLOR turns colour off and FORCE_COLOR turns it on.
import { homedir } from "node:os";
import { styleText } from "node:util";

type Format = Parameters<typeof styleText>[0];
type Stream = NodeJS.WriteStream;

/** `path` with the home folder written as ~. */
export function short(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Bytes in the unit a Mac's memory is sold in: 1.2 GB, 24 GB. */
export function gigabytes(bytes: number): string {
  const value = bytes / 1024 ** 3;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} GB`;
}

/** True when `stream` is a terminal a person reads. */
export const tty = (stream: Stream = process.stdout): boolean => Boolean(stream.isTTY);

/** `text` in the given styles; plain for a pipe, and under NO_COLOR. */
export const paint = (format: Format, text: string | number, stream: Stream = process.stdout): string =>
  styleText(format, String(text), { stream });

/** True when a person is at the keyboard and can be asked to pick: the picker reads stdin and draws on stderr. */
export const canAsk = (): boolean => Boolean(process.stdin.isTTY) && tty(process.stderr);

/** `text` in `style`, with every occurrence of a word underlined, which reads on dark and light themes alike. */
export function mark(text: string, words: string[], style: Format, stream: Stream = process.stdout): string {
  const found = words.filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!found.length || !tty(stream)) return paint(style, text, stream);
  return text
    .split(new RegExp(`(${found.join("|")})`, "i"))
    .map((part, index) => index % 2 ? paint(["bold", "underline"], part, stream) : paint(style, part, stream))
    .join("");
}

/** The terminal's width, or Infinity for a pipe, so piped lines are never cut. */
export const columns = (stream: Stream = process.stdout): number =>
  tty(stream) ? Math.max(stream.columns || 100, 40) : Infinity;

/** `text` cut to `max` characters, ending in an ellipsis when cut. */
export const fit = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

/** `text` re-flowed to fit `width`, each line after `indent`; blank lines separate paragraphs. */
export function wrap(text: string, width: number, indent = ""): string {
  const room = Math.max(20, width - indent.length);
  return text.split(/\n\s*\n/).map((paragraph) => {
    const lines: string[] = [];
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > room) {
        lines.push(indent + line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(indent + line);
    return lines.join("\n");
  }).join("\n\n");
}

/** A title followed by a rule to the terminal's edge; a pipe gets `== title ==`. */
export function rule(title: string, stream: Stream = process.stdout): string {
  if (!tty(stream)) return `== ${title} ==`;
  const width = Math.min(columns(stream), 100);
  const shown = fit(title, width - 4);
  return `${paint("dim", "──", stream)} ${paint("bold", shown, stream)} ${paint("dim", "─".repeat(Math.max(0, width - shown.length - 4)), stream)}`;
}

/** ✔ in a terminal, nothing in a pipe: the mark before a line that reports something done. */
export const done = (text: string): string => (tty() ? `${paint("green", "✔")} ${text}` : text);

/** An error on stderr, with an optional hint on the next line. */
export function printError(message: string, hint?: string): void {
  const err = process.stderr;
  err.write(`${tty(err) ? paint(["red", "bold"], "✖", err) : "crucible:"} ${message}\n`);
  if (hint) err.write(`  ${paint("dim", hint, err)}\n`);
}

/**
 * Rows as aligned columns. In a terminal the header is dim, `style` colours
 * each cell, and the column marked `flex` (the widest by default) shrinks so the
 * table fits; in a pipe every cell is printed whole.
 */
export function table(
  headers: string[],
  rows: string[][],
  { style, flex }: { style?: (cell: string, row: number, column: number) => string; flex?: number } = {},
): string {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const shrink = flex ?? widths.indexOf(Math.max(...widths));
  const over = widths.reduce((sum, width) => sum + width + 2, 0) - 2 - columns();
  if (over > 0) widths[shrink] = Math.max(headers[shrink]!.length, 12, widths[shrink]! - over);
  const line = (row: string[], index: number) => row.map((cell, column) => {
    const shown = fit(cell, widths[column]!);
    const padded = column === row.length - 1 ? shown : shown.padEnd(widths[column]!);
    if (index < 0) return paint("dim", padded);
    // Colour the text only, so the padding never turns into a coloured band.
    return style ? style(shown, index, column) + padded.slice(shown.length) : padded;
  }).join("  ").trimEnd();
  return [line(headers, -1), ...rows.map(line)].join("\n");
}

/** A bar of `width` cells, `fraction` of them filled, uncoloured so a table can measure it. */
export function bar(fraction: number, width = 12): string {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/** The candidates closest to `word`: those within a couple of typos, then those containing it. */
export function suggest(word: string, candidates: string[], limit = 4): string[] {
  const lower = word.toLowerCase();
  const unique = [...new Set(candidates)];
  const containing = unique.filter((candidate) => lower && candidate.toLowerCase().includes(lower));
  const near = unique
    .map((candidate) => ({ candidate, distance: distance(lower, candidate.toLowerCase()) }))
    .filter(({ candidate, distance: d }) => d <= Math.max(1, Math.floor(word.length / 3)) && !containing.includes(candidate))
    .sort((a, b) => a.distance - b.distance)
    .map(({ candidate }) => candidate);
  return [...near, ...containing].slice(0, limit);
}

/** `a`, `b` or `c` for a list of names. */
export const either = (names: string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

/** 45s, 12m 3s, 2h 5m, 3d 4h: the two largest units, the second left out when it is zero. */
export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const pair = (big: number, bigUnit: string, small: number, smallUnit: string) => `${big}${bigUnit}${small ? ` ${small}${smallUnit}` : ""}`;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return pair(minutes, "m", seconds % 60, "s");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? pair(hours, "h", minutes % 60, "m") : pair(Math.floor(hours / 24), "d", hours % 24, "h");
}

/** How long ago an ISO time was, or — when there is none. */
export function since(value: string | null | undefined): string {
  return value ? `${duration(Date.now() - Date.parse(value))} ago` : "—";
}

// The fewest single-character edits from a to b, where swapping two
// neighbours counts as one, as in "--yse" for "--yes".
function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const row = rows[i]!;
      row[j] = Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, rows[i - 2]![j - 2]! + 1);
    }
  }
  return rows[a.length]![b.length]!;
}
