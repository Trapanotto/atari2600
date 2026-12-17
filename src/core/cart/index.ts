import type { Cartridge, MapperType } from '../types';
import { checkMapperSize, detectMapper } from './detect';
import { DpcCart } from './dpc';
import {
  BankedCart, CommavidCart, E0Cart, E7Cart, FECart, PlainCart, TigervisionCart, UACart, mirrorTo,
} from './mappers';

export { detectMapper };

/** Creates a cartridge. Throws an Error with a German message for unusable ROMs. */
export function createCartridge(rom: Uint8Array, mapper?: MapperType): Cartridge {
  const type = mapper ?? detectMapper(rom);
  checkMapperSize(type, rom.length);
  switch (type) {
    case '2K': return new PlainCart('2K', mirrorTo(rom, 2048));
    case '4K': return new PlainCart('4K', mirrorTo(rom, 4096));
    case 'CV': return new CommavidCart(rom);
    case 'F8': return new BankedCart('F8', rom, 0xff8, 0);
    case 'F8SC': return new BankedCart('F8SC', rom, 0xff8, 128);
    case 'F6': return new BankedCart('F6', rom, 0xff6, 0);
    case 'F6SC': return new BankedCart('F6SC', rom, 0xff6, 128);
    case 'F4': return new BankedCart('F4', rom, 0xff4, 0);
    case 'F4SC': return new BankedCart('F4SC', rom, 0xff4, 128);
    case 'FA': return new BankedCart('FA', rom, 0xff8, 256);
    case 'FE': return new FECart(rom);
    case 'E0': return new E0Cart(rom);
    case 'E7': return new E7Cart(rom);
    case '3F': return new TigervisionCart('3F', rom);
    case '3E': return new TigervisionCart('3E', rom);
    case 'UA': return new UACart(rom);
    case 'DPC': return new DpcCart(rom);
  }
}
