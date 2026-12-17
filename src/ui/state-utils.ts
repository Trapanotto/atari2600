/** DOM-free helpers around savestate files. */

export const MAX_STATE_BYTES = 4 * 1024 * 1024;

/** Turns the (English) errors of Console.loadState into a message for the user. */
export function describeStateError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/different ROM/i.test(msg)) return 'Dieser Spielstand gehört zu einem anderen ROM. Bitte zuerst das passende ROM laden.';
  if (/Not a savestate/i.test(msg)) return 'Die Datei ist kein Spielstand dieses Emulators.';
  if (/Incompatible savestate version/i.test(msg)) return 'Der Spielstand stammt aus einer nicht kompatiblen Version des Emulators.';
  if (e instanceof RangeError || /truncated|trailing|bounds|offset/i.test(msg)) return 'Der Spielstand ist beschädigt oder unvollständig.';
  return msg;
}

/** File name for an exported savestate: ROM name without ROM extension, no characters that file systems reject. */
export function stateFileName(romName: string): string {
  let base = romName.replace(/\.(a26|bin|rom|a2600|atr)$/i, '');
  base = base.replace(/\.(a26|bin|rom)\)$/i, ')');
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (!base) base = 'atari2600';
  return `${base.slice(0, 80)}.a26state`;
}

/** Quick plausibility check of a ROM file before it is handed to the cartridge detection. */
export function sniffRomProblem(bytes: Uint8Array, name: string): string | null {
  if (bytes.length === 0) return `„${name}“ ist leer.`;
  if (bytes.length > 1024 * 1024) return `„${name}“ ist mit ${(bytes.length / 1024).toFixed(0)} KB zu groß für ein Atari-2600-Modul.`;
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5 || bytes[2] === 7) && (bytes[3] === 4 || bytes[3] === 6 || bytes[3] === 8)) {
    return 'ZIP-Archive werden nicht unterstützt. Bitte die ROM-Datei zuerst entpacken.';
  }
  let head = '';
  for (let i = 0; i < Math.min(bytes.length, 64); i++) head += String.fromCharCode(bytes[i]);
  if (/^\s*<(!doctype|html|head|body|\?xml)/i.test(head)) return `„${name}“ sieht nach einer Webseite aus, nicht nach einem ROM.`;
  return null;
}
