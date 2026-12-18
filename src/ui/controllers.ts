/** DOM-free description of the controller types that can be plugged into a port. */
import type { ControllerType } from '../core/types';

export const CONTROLLER_OPTIONS: { id: ControllerType; label: string; desc: string }[] = [
  { id: 'joystick', label: 'Joystick', desc: 'Standard-Joystick CX40 mit einem Feuerknopf.' },
  { id: 'paddles', label: 'Paddles', desc: 'Zwei Drehregler (CX30) pro Anschluss.' },
  { id: 'driving', label: 'Driving Controller', desc: 'Endlos drehbarer Lenkregler (CX20) mit Feuerknopf.' },
  { id: 'keypad', label: 'Tastenfeld', desc: 'Tastenfeld mit 12 Tasten (Video Touch Pad, Star Raiders).' },
  { id: 'trackball', label: 'Trackball (CX22)', desc: 'Trackball CX22/CX80, auch mit der Maus bedienbar.' },
  { id: 'mouseST', label: 'Atari-ST-Maus', desc: 'Maus im Atari-ST-Modus.' },
  { id: 'mouseAmiga', label: 'Amiga-Maus', desc: 'Maus im Amiga-Modus.' },
  { id: 'lightgun', label: 'Lightgun (XG-1)', desc: 'Lichtpistole: Mauszeiger oder Finger zielt aufs Bild, Klick drückt ab.' },
  { id: 'none', label: 'Nichts', desc: 'Kein Gerät angeschlossen.' },
];

export const CONTROLLER_TYPES: readonly ControllerType[] = CONTROLLER_OPTIONS.map((o) => o.id);

export function isControllerType(v: unknown): v is ControllerType {
  return typeof v === 'string' && (CONTROLLER_TYPES as readonly string[]).includes(v);
}

export function controllerLabel(t: ControllerType): string {
  return CONTROLLER_OPTIONS.find((o) => o.id === t)?.label ?? t;
}

/** Trackball and both mice deliver relative motion. */
export function isRelativeMouse(t: ControllerType): boolean {
  return t === 'trackball' || t === 'mouseST' || t === 'mouseAmiga';
}

/** The five direction keys and the fire key of the port (p0.* / p1.*) have a meaning for this type. */
export function usesStickKeys(t: ControllerType): boolean {
  return t !== 'none' && t !== 'keypad';
}

/**
 * Tokens used by data-needs="..." in index.html: every attached type plus "relative" for trackball and mice.
 * An element with data-needs is shown only if one of its tokens is in the set.
 */
export function neededTokens(controllers: readonly ControllerType[]): Set<string> {
  const out = new Set<string>();
  for (const c of controllers) {
    out.add(c);
    if (isRelativeMouse(c)) out.add('relative');
  }
  return out;
}

export function isNeeded(needs: string, tokens: ReadonlySet<string>): boolean {
  return needs.split(/\s+/).some((n) => n !== '' && tokens.has(n));
}

/** Controller pairs that are legal: the effective choice of a port is the ROM's own one or else the global default. */
export function effectiveControllers(
  global: readonly [ControllerType, ControllerType],
  perRom: readonly [ControllerType | null, ControllerType | null] | null,
): [ControllerType, ControllerType] {
  return [perRom?.[0] ?? global[0], perRom?.[1] ?? global[1]];
}
