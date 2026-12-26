// A list a person filters by typing and picks from with the arrow keys. It is
// drawn on stderr, so a command's stdout stays clean for a pipe.
import { emitKeypressEvents, type Key } from "node:readline";
import { fit, mark, paint } from "./term.js";

export interface PickEntry<T> {
  name: string;
  note: string;
  value: T;
}

/** Lines around the list: the prompt, a blank line above the list and below it, and the keys. */
const CHROME = 4;
/** Node waits this long after Esc for the rest of an arrow key's code, so Esc alone cancels at once. */
const ESCAPE_MS = 30;

export const wordsOf = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** The entries whose name or note contain every word of `query`. */
export function matching<T extends { name: string; note: string }>(entries: T[], query: string): T[] {
  const words = wordsOf(query);
  return entries.filter((entry) => words.every((word) => `${entry.name} ${entry.note}`.toLowerCase().includes(word)));
}

/**
 * The picker as lines of at most `width` characters and `height` lines. `top`
 * is the entry the window started at last time; the new one comes back.
 */
export function frame({ title, total, shown, query, selected, top = 0, width, height, stream = process.stderr }: {
  title: string; total: number; shown: { name: string; note: string }[]; query: string; selected: number; top?: number; width: number; height: number; stream?: NodeJS.WriteStream;
}): { lines: string[]; top: number } {
  const dim = (text: string) => paint("dim", text, stream);
  const words = wordsOf(query);
  const nameWidth = Math.max(0, ...shown.map((entry) => entry.name.length));
  const rows = shown.map((entry, index) => {
    const on = index === selected;
    const pointer = on ? paint(["bold", "magenta"], "❯", stream) : " ";
    const note = mark(fit(entry.note, width - nameWidth - 4), words, on ? "reset" : "dim", stream);
    return `${pointer} ${mark(entry.name, words, ["bold", "cyan"], stream)}${" ".repeat(nameWidth - entry.name.length)}  ${note}`;
  });
  if (rows.length === 0) rows.push(dim(`  Nothing matches “${query.trim()}”.`));
  // A list too long for the window keeps the pointer in view and says when more is hidden.
  const room = Math.max(1, height - CHROME);
  const start = Math.max(0, Math.min(Math.max(top, selected - room + 1), selected, rows.length - room));
  return {
    lines: [
      `${paint(["bold", "magenta"], title, stream)} ${paint("cyan", "❯", stream)} ${query || dim("type to filter")}`,
      start > 0 ? dim("  ↑ more") : "",
      ...rows.slice(start, start + room),
      start + room < rows.length ? dim("  ↓ more") : "",
      dim(fit(`  ${shown.length} of ${total} · ↑↓ move · enter choose · esc cancel`, width)),
    ],
    top: start,
  };
}

/** Lets a person pick one entry, the first selected to begin with. Resolves to its value, or null when they cancel. */
export function pick<T>(title: string, entries: PickEntry<T>[], query = ""): Promise<T | null> {
  const { stdin: input, stderr: output } = process;
  let shown = matching(entries, query);
  let selected = 0;
  let top = 0;
  // The cursor rests on the prompt, after the query, so each redraw starts from that line.
  const draw = () => {
    const drawn = frame({ title, total: entries.length, shown, query, selected, top, width: Math.max(40, output.columns || 80), height: (output.rows || 24) - 1 });
    top = drawn.top;
    output.write(`\r\x1b[J${drawn.lines.join("\n")}\x1b[${drawn.lines.length - 1}A\x1b[${title.length + query.length + 4}G`);
  };
  return new Promise((resolve) => {
    const finish = (value: T | null) => {
      input.off("keypress", onKey);
      output.off("resize", draw);
      input.setRawMode(false);
      input.pause();
      // Clear the picker and let long lines wrap again.
      output.write("\r\x1b[J\x1b[?7h");
      resolve(value);
    };
    const filter = (next: string) => {
      query = next;
      shown = matching(entries, query);
      selected = top = 0;
    };
    const onKey = (text: string | undefined, key: Key) => {
      const step = (by: number) => { if (shown.length) selected = (selected + by + shown.length) % shown.length; };
      if (key.name === "return") {
        if (shown.length) finish(shown[selected]!.value);
        return;
      }
      if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) return finish(null);
      if (key.name === "up" || (key.ctrl && key.name === "p") || (key.shift && key.name === "tab")) step(-1);
      else if (key.name === "down" || (key.ctrl && key.name === "n") || key.name === "tab") step(1);
      else if (key.name === "backspace") filter(query.slice(0, -1));
      else if (key.ctrl && key.name === "u") filter("");
      else if (text && !key.ctrl && !key.meta && text >= " " && text !== "\x7f") filter(query + text);
      else return;
      draw();
    };
    // Node reads escapeCodeTimeout off this object; its types ask for a whole readline interface.
    emitKeypressEvents(input, { escapeCodeTimeout: ESCAPE_MS } as unknown as Parameters<typeof emitKeypressEvents>[1]);
    input.setRawMode(true);
    input.resume();
    input.on("keypress", onKey);
    output.on("resize", draw);
    // No wrapping while the picker is up: a wrapped line would throw the redraw off by a row.
    output.write("\x1b[?7l");
    draw();
  });
}
