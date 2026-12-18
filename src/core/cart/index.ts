import type { Cartridge, MapperType } from '../types';
import { checkMapperSize, detectMapper } from './detect';
import { createArmCart } from './arm-carts';
import { DpcCart } from './dpc';
import {
  BankedCart, CommavidCart, E0Cart, E7Cart, FECart, PlainCart, TigervisionCart, UACart, mirrorTo,
} from './mappers';
import {
  Brazil03E0Cart, F0Cart, FcCart, JaneCart, MdmCart, SbCart, Tigervision3EPlusCart, WdCart, Wf8Cart, X07Cart,
  createEconoBanking, createFotomania,
} from './rare';
import { SuperchargerCart } from './supercharger';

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
    case 'AR': return new SuperchargerCart(rom);
    case '3E+': return new Tigervision3EPlusCart(rom);
    // The EF/DF/BF family: one hotspot per 4K bank, optionally with the 128 byte Superchip RAM. DF wakes in bank 15.
    case 'EF': return new BankedCart('EF', rom, 0xfe0, 0);
    case 'EFSC': return new BankedCart('EFSC', rom, 0xfe0, 128);
    case 'DF': return new BankedCart('DF', rom, 0xfc0, 0, 15);
    case 'DFSC': return new BankedCart('DFSC', rom, 0xfc0, 128, 15);
    case 'BF': return new BankedCart('BF', rom, 0xf80, 0);
    case 'BFSC': return new BankedCart('BFSC', rom, 0xf80, 128);
    case 'F0': return new F0Cart(rom);
    case 'FC': return new FcCart(rom);
    case 'SB': return new SbCart(rom);
    case 'WD': return new WdCart(rom);
    case 'WF8': return new Wf8Cart(rom);
    case 'X07': return new X07Cart(rom);
    case 'MDM': return new MdmCart(rom);
    case 'JANE': return new JaneCart(rom);
    case '03E0': return new Brazil03E0Cart(rom);
    case '0840': return createEconoBanking(rom);
    case '0FA0': return createFotomania(rom);
    case 'DPC+': case 'CDF': return createArmCart(type, rom);
  }
}
