/** Mapper choices for the module panel: groups and short German descriptions. */
import type { MapperType } from '../core/types';

export const MAPPER_INFO: Record<MapperType, string> = {
  '2K': '2 KB, ohne Bankwechsel',
  '4K': '4 KB, ohne Bankwechsel',
  CV: 'Commavid: 2 KB ROM mit 1 KB RAM',
  F8: 'Atari 8 KB, 2 Bänke',
  F8SC: 'Atari 8 KB mit Super Chip (128 Byte RAM)',
  F6: 'Atari 16 KB, 4 Bänke',
  F6SC: 'Atari 16 KB mit Super Chip',
  F4: 'Atari 32 KB, 8 Bänke',
  F4SC: 'Atari 32 KB mit Super Chip',
  FA: 'CBS RAM Plus, 12 KB mit 256 Byte RAM',
  FE: 'Activision 8 KB, Bankwechsel über den Stapel',
  E0: 'Parker Brothers 8 KB, vier 1-KB-Segmente',
  E7: 'M-Network 16 KB mit RAM',
  '3F': 'Tigervision, Bankwahl per Schreibzugriff auf $3F',
  '3E': '3F mit bis zu 32 KB RAM (Krokodile Cart)',
  UA: 'UA Limited, 8 KB',
  DPC: 'Pitfall II, mit Zusatzchip für Grafik und Musik',
  AR: 'Supercharger, Kassettenabbild (Vielfache von 8448 Byte)',
  '3E+': 'Erweiterte 3E-Variante mit ROM und RAM in 1-KB-Segmenten',
  DF: 'Homebrew, 128 KB, 4-KB-Bänke',
  DFSC: 'Homebrew, 128 KB mit Super Chip',
  BF: 'Homebrew, 256 KB, 4-KB-Bänke',
  BFSC: 'Homebrew, 256 KB mit Super Chip',
  EF: 'Homebrew, 64 KB, 4-KB-Bänke',
  EFSC: 'Homebrew, 64 KB mit Super Chip',
  F0: 'Dynacom Megaboy, 64 KB, 16 Bänke',
  FC: 'Seltenes Bankwechsel-Schema (FC)',
  SB: 'Superbanking, 128 oder 256 KB',
  WD: 'Wickstead Design, 8 KB mit RAM',
  WF8: 'F8-Abwandlung (WF8)',
  X07: 'AtariAge X07, 64 KB',
  MDM: 'Menu Driven Megacart (Multicart)',
  JANE: 'Multicart-Schema (JANE)',
  '03E0': 'Brasilianische E0-Abwandlung (03E0)',
  '0840': 'EconoBanking, 8 KB (0840)',
  '0FA0': 'Brasilianisch, Fotomania (0FA0)',
  'DPC+': 'Harmony/Melody mit ARM-Prozessor (DPC+)',
  CDF: 'Harmony/Melody mit ARM-Prozessor (CDF)',
};

export const MAPPER_GROUPS: { label: string; items: MapperType[] }[] = [
  { label: 'Standard', items: ['2K', '4K', 'F8', 'F8SC', 'F6', 'F6SC', 'F4', 'F4SC'] },
  { label: 'Seltene Module', items: ['CV', 'FA', 'FE', 'E0', 'E7', '3F', 'UA', 'DPC', 'AR', 'F0', 'SB', 'WD', '03E0', '0840', '0FA0'] },
  { label: 'Homebrew', items: ['3E', '3E+', 'DF', 'DFSC', 'BF', 'BFSC', 'EF', 'EFSC', 'FC', 'WF8', 'X07', 'MDM', 'JANE'] },
  { label: 'ARM (Harmony/Melody)', items: ['DPC+', 'CDF'] },
];

export function mapperOptionText(m: MapperType): string {
  return `${m} – ${MAPPER_INFO[m]}`;
}
