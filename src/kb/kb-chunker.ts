/** Splits file text into overlapping line windows, keeping 1-based inclusive line numbers. */
export interface Chunk {
  startLine: number;
  endLine: number;
  text: string;
}

export const CHUNK_LINES = 60;
export const CHUNK_OVERLAP = 10;

export function chunkText(text: string, windowLines = CHUNK_LINES, overlap = CHUNK_OVERLAP): Chunk[] {
  if (windowLines <= 0 || overlap < 0 || overlap >= windowLines) {
    throw new Error(`Invalid chunk window ${windowLines}/${overlap}`);
  }
  const lines = text.split(/\r?\n/);
  // A trailing newline produces an empty last element that is not a real line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const chunks: Chunk[] = [];
  const step = windowLines - overlap;
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(start + windowLines, lines.length);
    const body = lines.slice(start, end).join("\n");
    if (body.trim() !== "") chunks.push({ startLine: start + 1, endLine: end, text: body });
    if (end === lines.length) break;
  }
  return chunks;
}
