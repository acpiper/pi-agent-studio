// Strict-LF JSONL line splitter shared by the RPC client and the pi relay
// (no `readline`: it also splits on U+2028/U+2029, which JSON allows in strings).

import { StringDecoder } from "node:string_decoder";

export function attachJsonlReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
): void {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (raw: string) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length > 0) onLine(line);
  };
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      emit(line);
    }
  });
  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) emit(buffer);
    buffer = "";
  });
}
