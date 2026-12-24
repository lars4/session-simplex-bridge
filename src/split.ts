// SimpleX refuses messages above roughly 15 KB (measured as JSON). Longer ones are split.
export const SIMPLEX_MAX_JSON = 14_000;

const jsonBytes = (s: string) => Buffer.byteLength(JSON.stringify(s));

/** Splits text into pieces that each stay below `max` JSON bytes, preferably at line breaks or spaces. */
export function splitText(text: string, max = SIMPLEX_MAX_JSON): string[] {
  if (jsonBytes(text) <= max) return [text];
  const out: string[] = [];
  let piece = "";
  let size = 2;
  for (const ch of text) {
    const n = jsonBytes(ch) - 2;
    if (size + n > max) {
      const cut = Math.max(piece.lastIndexOf("\n"), piece.lastIndexOf(" "));
      const at = cut > piece.length * 0.7 ? cut + 1 : piece.length;
      out.push(piece.slice(0, at));
      piece = piece.slice(at);
      size = jsonBytes(piece);
    }
    piece += ch;
    size += n;
  }
  if (piece) out.push(piece);
  return out;
}
