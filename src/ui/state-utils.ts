/** DOM-free helpers around savestate files. */

export const MAX_STATE_BYTES = 4 * 1024 * 1024;

/** Largest ROM file accepted: 512 KB cartridges plus a header, Supercharger tapes (multiples of 8448 bytes) and some slack. */
export const MAX_ROM_BYTES = 1024 * 1024;

/** Size of one Supercharger load. */
export const SUPERCHARGER_LOAD = 8448;

/**
 * Turns an exception thrown by the core while running into a message for the user (German, no stack).
 * The original text is appended because it names the cause precisely.
 */
export function describeCoreError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const tech = msg ? ` (${msg})` : '';
  if (/budget|instruction limit|too many instructions|step limit|infinite loop|runaway|Endlosschleife/i.test(msg)) {
    return `Das ARM-Programm des Moduls hat sein Befehlsbudget überschritten, vermutlich wegen einer Endlosschleife oder nicht unterstützter Befehle. Die Emulation wurde angehalten.${tech}`;
  }
  if (/arm|thumb/i.test(msg)) return `Der ARM-Prozessor des Moduls ist auf einen Fehler gelaufen. Die Emulation wurde angehalten.${tech}`;
  if (e instanceof RangeError) return `Interner Bereichsfehler im Emulator. Die Emulation wurde angehalten.${tech}`;
  return `Die Emulation wurde wegen eines Fehlers angehalten.${tech}`;
}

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
  if (bytes.length > MAX_ROM_BYTES) return `„${name}“ ist mit ${(bytes.length / 1024).toFixed(0)} KB zu groß für ein Atari-2600-Modul (höchstens ${MAX_ROM_BYTES / 1024} KB).`;
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5 || bytes[2] === 7) && (bytes[3] === 4 || bytes[3] === 6 || bytes[3] === 8)) {
    return 'ZIP-Archive werden nicht unterstützt. Bitte die ROM-Datei zuerst entpacken.';
  }
  let head = '';
  for (let i = 0; i < Math.min(bytes.length, 64); i++) head += String.fromCharCode(bytes[i]);
  if (/^\s*<(!doctype|html|head|body|\?xml)/i.test(head)) return `„${name}“ sieht nach einer Webseite aus, nicht nach einem ROM.`;
  return null;
}
