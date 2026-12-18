import type { TiaRevision } from '../types';

/**
 * Documented differences between TIA chips found in real consoles. Each preset is named after the
 * game in which the deviation is most visible and enables exactly one of them:
 *
 * - player / missile / ball phase: on some chips the HMOVE "more movement" pulse and the object's
 *   own motion clock do not overlap. In HBLANK nothing changes (a stuffed pulse is a plain edge
 *   anyway); in the visible part a stuff that coincides with a motion clock edge is then a separate
 *   edge that really moves the object, instead of merging into one stretched pulse (the measured
 *   standard behaviour, tia/objects.ts). Visible: late HMOVE / repeated HMOVE pulses (Kool-Aid Man
 *   players, Cosmic Ark starfield missiles, Pesco ball). This is the simplest model of "inverted
 *   motion clock phase"; the merge details of such chips are not measured.
 * - playfield bits: PF0-PF2 writes take effect one colour clock later (Quick Step!).
 * - playfield / background colour: COLUPF / COLUBK writes take effect one colour clock later
 *   (Matchie line, Indy 500 menu).
 * - player VDEL swap: the copy of GRP into the other player's delayed register that a GRP0 / GRP1
 *   write triggers happens one colour clock after the new value lands (He-Man title).
 *   (A late ball swap on GRP1 is supported by the model but has no preset.)
 *
 * The assignment of the names to the deviations follows the commonly documented list of TIA
 * revision presets; the timing of each deviation is one colour clock as documented.
 */
export interface TiaQuirks {
  playerPhase: boolean;
  missilePhase: boolean;
  ballPhase: boolean;
  pfBits: boolean;
  pfColor: boolean;
  bkColor: boolean;
  playerSwap: boolean;
  ballSwap: boolean;
}

const NONE: TiaQuirks = {
  playerPhase: false, missilePhase: false, ballPhase: false,
  pfBits: false, pfColor: false, bkColor: false, playerSwap: false, ballSwap: false,
};

export const TIA_QUIRKS: Record<TiaRevision, TiaQuirks> = {
  standard: NONE,
  koolaidman: { ...NONE, playerPhase: true },
  cosmicark: { ...NONE, missilePhase: true },
  pesco: { ...NONE, ballPhase: true },
  quickstep: { ...NONE, pfBits: true },
  matchie: { ...NONE, pfColor: true },
  indy500: { ...NONE, bkColor: true },
  heman: { ...NONE, playerSwap: true },
};

/** German names for the settings dialog; keys in display order. */
export const TIA_REVISIONS: Record<TiaRevision, string> = {
  standard: 'Standard',
  koolaidman: 'Abweichend: HMOVE-Impulse im Bild bewegen Spieler (Kool-Aid Man)',
  cosmicark: 'Abweichend: HMOVE-Impulse im Bild bewegen Geschosse (Cosmic Ark)',
  pesco: 'Abweichend: HMOVE-Impulse im Bild bewegen den Ball (Pesco)',
  quickstep: 'Abweichend: Spielfeld-Bits 1 Takt später (Quick Step!)',
  matchie: 'Abweichend: Spielfeldfarbe 1 Takt später (Matchie)',
  indy500: 'Abweichend: Hintergrundfarbe 1 Takt später (Indy 500)',
  heman: 'Abweichend: VDEL-Umschaltung der Spieler 1 Takt später (He-Man)',
};
