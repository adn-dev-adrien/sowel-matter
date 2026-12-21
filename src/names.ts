/** Matter's `NodeLabel` limit, in bytes of UTF-8. */
export const MAX_NAME_BYTES = 32;

export const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");

/** The longest prefix of `text` that fits `maxBytes`, cut on a character boundary. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

/** The name Alexa hears: the voice name as given (refused beforehand when too long), else the Sowel name, cut to fit. */
export function effectiveName(sowelName: string, voiceName: string | null): string {
  return truncateUtf8(voiceName ?? sowelName.trim(), MAX_NAME_BYTES);
}

/** Case- and accent-insensitive form two names are compared by. */
export function collisionKey(name: string): string {
  return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}
