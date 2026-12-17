import { describe, it, expect } from 'vitest';
import { OPCODES, MODE_LENGTH } from '../src/tools/opcodes';
import { disassemble } from '../src/tools/disasm';
import { assemble, assembleBlock } from '../src/tools/asm';

/** Read callback over a byte array that starts at `base`; outside the array reads 0. */
function memory(bytes: number[], base: number): (addr: number) => number {
  return (addr) => {
    const i = addr - base;
    return i >= 0 && i < bytes.length ? bytes[i] : 0;
  };
}

function dis(bytes: number[], addr = 0xf000) {
  return disassemble(memory(bytes, addr), addr);
}

describe('opcode table', () => {
  it('has 256 entries with lengths matching the addressing mode', () => {
    expect(OPCODES).toHaveLength(256);
    OPCODES.forEach((o) => {
      expect(o.length).toBe(MODE_LENGTH[o.mode]);
    });
  });

  it('has 151 documented and 105 illegal opcodes', () => {
    const illegal = OPCODES.filter((o) => o.illegal).length;
    expect(illegal).toBe(105);
    expect(OPCODES.length - illegal).toBe(151);
  });

  it('matches known entries', () => {
    expect(OPCODES[0xa9]).toEqual({ mnemonic: 'LDA', mode: 'imm', length: 2, cycles: 2, pageCross: false, illegal: false });
    expect(OPCODES[0xbd]).toEqual({ mnemonic: 'LDA', mode: 'abx', length: 3, cycles: 4, pageCross: true, illegal: false });
    expect(OPCODES[0x9d]).toEqual({ mnemonic: 'STA', mode: 'abx', length: 3, cycles: 5, pageCross: false, illegal: false });
    expect(OPCODES[0xe6]).toEqual({ mnemonic: 'INC', mode: 'zp', length: 2, cycles: 5, pageCross: false, illegal: false });
    expect(OPCODES[0x6c]).toEqual({ mnemonic: 'JMP', mode: 'ind', length: 3, cycles: 5, pageCross: false, illegal: false });
    expect(OPCODES[0x20]).toEqual({ mnemonic: 'JSR', mode: 'abs', length: 3, cycles: 6, pageCross: false, illegal: false });
    expect(OPCODES[0xb1]).toEqual({ mnemonic: 'LDA', mode: 'izy', length: 2, cycles: 5, pageCross: true, illegal: false });
    expect(OPCODES[0x91]).toEqual({ mnemonic: 'STA', mode: 'izy', length: 2, cycles: 6, pageCross: false, illegal: false });
    expect(OPCODES[0xea]).toEqual({ mnemonic: 'NOP', mode: 'imp', length: 1, cycles: 2, pageCross: false, illegal: false });
    expect(OPCODES[0x0a]).toMatchObject({ mnemonic: 'ASL', mode: 'imp', illegal: false });
  });

  it('flags undocumented opcodes', () => {
    expect(OPCODES[0xa7]).toMatchObject({ mnemonic: 'LAX', mode: 'zp', illegal: true });
    expect(OPCODES[0xeb]).toMatchObject({ mnemonic: 'SBC', mode: 'imm', illegal: true });
    expect(OPCODES[0x02]).toMatchObject({ mnemonic: 'JAM', illegal: true });
    expect(OPCODES[0x1a]).toMatchObject({ mnemonic: 'NOP', mode: 'imp', illegal: true });
    expect(OPCODES[0xcb]).toMatchObject({ mnemonic: 'SBX', illegal: true });
    const names = new Set(OPCODES.filter((o) => o.illegal).map((o) => o.mnemonic));
    for (const m of ['SLO', 'RLA', 'SRE', 'RRA', 'SAX', 'LAX', 'DCP', 'ISC', 'ANC', 'ALR', 'ARR', 'SBX',
      'LAS', 'SHA', 'SHX', 'SHY', 'TAS', 'XAA', 'LXA', 'JAM', 'NOP', 'SBC']) {
      expect(names.has(m), m).toBe(true);
    }
  });
});

describe('disassemble', () => {
  it('formats standard syntax with upper-case hex', () => {
    expect(dis([0xb1, 0x80]).text).toBe('LDA ($80),Y');
    expect(dis([0xa9, 0x05]).text).toBe('LDA #$05');
    expect(dis([0xbd, 0x34, 0x12]).text).toBe('LDA $1234,X');
    expect(dis([0xa1, 0xf0]).text).toBe('LDA ($F0,X)');
    expect(dis([0x6c, 0x34, 0x12]).text).toBe('JMP ($1234)');
    expect(dis([0x0a]).text).toBe('ASL A');
    expect(dis([0xea]).text).toBe('NOP');
  });

  it('returns addr, bytes and length', () => {
    const d = dis([0xad, 0x00, 0x80], 0xf000);
    expect(d).toEqual({ addr: 0xf000, bytes: [0xad, 0x00, 0x80], text: 'LDA $8000', length: 3 });
  });

  it('resolves branch targets', () => {
    expect(dis([0xd0, 0xfe]).text).toBe('BNE $F000'); // branch to itself
    expect(dis([0xf0, 0x05]).text).toBe('BEQ $F007');
    expect(dis([0x90, 0x80]).text).toBe('BCC $EF82');
  });

  it('wraps 16 bit addresses', () => {
    const read = (a: number): number => ({ 0xffff: 0xad, 0x0000: 0x34, 0x0001: 0x12 } as Record<number, number>)[a] ?? 0;
    const d = disassemble(read, 0xffff);
    expect(d.addr).toBe(0xffff);
    expect(d.bytes).toEqual([0xad, 0x34, 0x12]);
    expect(d.text).toBe('LDA $1234');
    // branch crossing the top of memory
    const b = disassemble((a) => (a === 0xfffe ? 0xd0 : a === 0xffff ? 0x02 : 0), 0xfffe);
    expect(b.text).toBe('BNE $0002');
  });

  it('marks illegal opcodes with a leading star', () => {
    expect(dis([0xa7, 0x80]).text).toBe('*LAX $80');
    expect(dis([0x1a]).text).toBe('*NOP');
    expect(dis([0x02]).text).toBe('*JAM');
  });

  it('uses TIA and RIOT names, write names for stores and read-modify-write', () => {
    expect(dis([0x85, 0x02]).text).toBe('STA WSYNC');
    expect(dis([0xa5, 0x02]).text).toBe('LDA CXP0FB');
    expect(dis([0xe6, 0x02]).text).toBe('INC WSYNC');
    expect(dis([0x85, 0x1b]).text).toBe('STA GRP0');
    expect(dis([0x8d, 0x96, 0x02]).text).toBe('STA TIM64T');
    expect(dis([0xad, 0x84, 0x02]).text).toBe('LDA INTIM');
    expect(dis([0xad, 0x80, 0x02]).text).toBe('LDA SWCHA');
    expect(dis([0xbd, 0x0d, 0x00]).text).toBe('LDA INPT5,X');
    expect(dis([0xa5, 0x80]).text).toBe('LDA $80');
  });
});

/** Disassembly text of a single instruction is reproduced exactly by reassembling it. */
describe('round trip disassemble / assemble', () => {
  it('reassembles every opcode to the same text', () => {
    for (let op = 0; op < 256; op++) {
      const bytes = [op, 0x80, 0x12];
      const d = dis(bytes, 0xf000);
      const source = d.text.replace(/^\*/, '');
      const block = assembleBlock(`org $F000\n${source}`);
      expect(block.origin, source).toBe(0xf000);
      expect(block.bytes.length, source).toBe(d.length);
      // The illegal flag is not part of the source text, so the star is ignored (NOP $1A -> NOP).
      const again = dis(Array.from(block.bytes), 0xf000);
      expect(again.text.replace(/^\*/, ''), `opcode ${op.toString(16)}`).toBe(source);
    }
  });

  it('reassembles named registers to the same bytes', () => {
    const bytes = assemble('org $F000\nSTA WSYNC\nLDA CXP0FB\nSTA TIM64T\nLDA SWCHA');
    expect(Array.from(bytes)).toEqual([0x85, 0x02, 0xa5, 0x02, 0x8d, 0x96, 0x02, 0xad, 0x80, 0x02]);
  });
});

describe('assembler', () => {
  it('assembles a small program', () => {
    const bytes = assemble('org $F000\nstart:\n  LDA #$05\n  STA $80\n  JMP start');
    expect(Array.from(bytes)).toEqual([0xa9, 0x05, 0x85, 0x80, 0x4c, 0x00, 0xf0]);
  });

  it('is case-insensitive for mnemonics and directives', () => {
    expect(Array.from(assemble('ORG $F000\nlda #1\nNop'))).toEqual([0xa9, 0x01, 0xea]);
  });

  it('resolves forward labels', () => {
    const bytes = assemble('org $F000\n  JMP later\n  NOP\nlater:\n  NOP');
    expect(Array.from(bytes)).toEqual([0x4c, 0x04, 0xf0, 0xea, 0xea]);
  });

  it('scopes local labels to the last global label', () => {
    const src = [
      'org $F000',
      'main:',
      '  LDX #3',
      '.loop:',
      '  DEX',
      '  BNE .loop',
      'other:',
      '.loop:',
      '  INY',
      '  BNE .loop',
    ].join('\n');
    expect(Array.from(assemble(src))).toEqual([0xa2, 0x03, 0xca, 0xd0, 0xfd, 0xc8, 0xd0, 0xfd]);
  });

  it('supports constants and * as current address', () => {
    const bytes = assemble('org $F000\nCOLOR = $42\n  LDA #COLOR\n  STA COLOR\n  LDA #*&$FF');
    // the last instruction is at $F004
    expect(Array.from(bytes)).toEqual([0xa9, 0x42, 0x85, 0x42, 0xa9, 0x04]);
  });

  it('evaluates expressions and operators', () => {
    const src = [
      'org $F000',
      'LDA #(3+4)*2',      // 14
      'LDA #>$1234',       // 0x12
      'LDA #<$1234',       // 0x34
      'LDA #%1010 ^ 3',    // 9
      'LDA #1 << 4 | 1',   // 17
      "LDA #'A'",          // 0x41
      'LDA #10 / 3',       // 3
      'LDA #-1',           // 0xff
      'LDA #$F0 & $3C',    // 0x30
      'LDA #100 - 2 - 3',  // left associative: 95 = 0x5f
    ].join('\n');
    expect(Array.from(assemble(src))).toEqual([
      0xa9, 0x0e, 0xa9, 0x12, 0xa9, 0x34, 0xa9, 0x09, 0xa9, 0x11, 0xa9, 0x41,
      0xa9, 0x03, 0xa9, 0xff, 0xa9, 0x30, 0xa9, 0x5f,
    ]);
  });

  it('applies unary low and high byte to the operand', () => {
    const bytes = assemble('org $F000\nLDA #<table\nLDA #>table\ntable = $1280');
    expect(Array.from(bytes)).toEqual([0xa9, 0x80, 0xa9, 0x12]);
  });

  it('chooses zero page when the value is known and below 256, absolute otherwise', () => {
    expect(Array.from(assemble('org $F000\nLDA $80'))).toEqual([0xa5, 0x80]);
    expect(Array.from(assemble('org $F000\nLDA.w $80'))).toEqual([0xad, 0x80, 0x00]);
    expect(Array.from(assemble('org $F000\nLDA $80,X'))).toEqual([0xb5, 0x80]);
    expect(Array.from(assemble('org $F000\nLDA.w $80,X'))).toEqual([0xbd, 0x80, 0x00]);
    expect(Array.from(assemble('org $F000\nLDA $1280'))).toEqual([0xad, 0x80, 0x12]);
    expect(() => assemble('org $F000\nLDA.b $1280')).toThrow(/out of range/);
    expect(() => assemble('org $F000\nLDA.b $1280')).toThrow(/Line 2/);
  });

  it('keeps forward references absolute, consistently in both passes', () => {
    const bytes = assemble('org $F000\nLDA later\nlater = $80\nLDA here\nhere:\nNOP');
    expect(Array.from(bytes)).toEqual([0xad, 0x80, 0x00, 0xad, 0x06, 0xf0, 0xea]);
  });

  it('uses predefined TIA and RIOT symbols', () => {
    const bytes = assemble('org $F000\nSTA WSYNC\nLDA CXP0FB\nSTA GRP0\nLDA INTIM\nSTA TIM64T\nLDA INPT5');
    expect(Array.from(bytes)).toEqual([
      0x85, 0x02, 0xa5, 0x02, 0x85, 0x1b, 0xad, 0x84, 0x02, 0x8d, 0x96, 0x02, 0xa5, 0x0d,
    ]);
  });

  it('selects indexed, indirect and illegal forms', () => {
    expect(Array.from(assemble('org $F000\nLDA ($80,X)'))).toEqual([0xa1, 0x80]);
    expect(Array.from(assemble('org $F000\nLDA ($80),Y'))).toEqual([0xb1, 0x80]);
    expect(Array.from(assemble('org $F000\nJMP ($1234)'))).toEqual([0x6c, 0x34, 0x12]);
    expect(Array.from(assemble('org $F000\nLAX $80'))).toEqual([0xa7, 0x80]);
    expect(Array.from(assemble('org $F000\nLAX ($80),Y'))).toEqual([0xb3, 0x80]);
    expect(Array.from(assemble('org $F000\nSBX #5\nNOP\nJAM'))).toEqual([0xcb, 0x05, 0xea, 0x02]);
  });

  it('computes relative branches', () => {
    const bytes = assemble('org $F000\nBNE skip\nNOP\nNOP\nskip:\nRTS');
    expect(Array.from(bytes)).toEqual([0xd0, 0x02, 0xea, 0xea, 0x60]);
    const back = assemble('org $F000\nloop:\nDEX\nBPL loop');
    expect(Array.from(back)).toEqual([0xca, 0x10, 0xfd]);
  });

  it('emits data directives', () => {
    const block = assembleBlock(
      ['org $F000', '.byte 1, 2, $FF', '.word $1234, label', 'label:', '.fill 3, $EA', '.align 4', '.byte 9'].join('\n'),
    );
    expect(block.origin).toBe(0xf000);
    // .align 4 at $F00A pads to $F00C, the gap $F00A-$F00B is filled with $FF
    expect(Array.from(block.bytes)).toEqual([
      0x01, 0x02, 0xff, 0x34, 0x12, 0x07, 0xf0, 0xea, 0xea, 0xea, 0xff, 0xff, 0x09,
    ]);
  });

  it('treats ; inside character literals as data', () => {
    expect(Array.from(assemble("org $F000\n.byte ';', ','"))).toEqual([0x3b, 0x2c]);
  });

  it('accepts * = origin syntax and reports the lowest address', () => {
    const block = assembleBlock('*= $E000\nNOP');
    expect(block.origin).toBe(0xe000);
    expect(Array.from(block.bytes)).toEqual([0xea]);
  });

  it('fills gaps between origins with $FF', () => {
    const block = assembleBlock('org $F000\nNOP\norg $FFFC\n.word $F000');
    expect(block.origin).toBe(0xf000);
    expect(block.bytes).toHaveLength(0xffe);
    expect(block.bytes[0]).toBe(0xea);
    expect(block.bytes[0xfffc - 0xf000]).toBe(0x00);
    expect(block.bytes[0xfffd - 0xf000]).toBe(0xf0);
    expect(block.bytes[1]).toBe(0xff);
  });

  it('returns an empty array for an empty program', () => {
    expect(assemble('')).toHaveLength(0);
    expect(assemble('; only a comment')).toHaveLength(0);
  });

  it('ignores comments', () => {
    expect(Array.from(assemble('org $F000 ; origin\n  NOP ; no-op\n; full line'))).toEqual([0xea]);
  });
});

describe('assembler errors', () => {
  it('reports unknown mnemonics with line number and text', () => {
    expect(() => assemble('org $F000\n  FOO #1')).toThrow(/Line 2.*unknown mnemonic 'FOO'.*FOO #1/);
  });

  it('reports unknown symbols', () => {
    expect(() => assemble('org $F000\nLDA nowhere')).toThrow(/Line 2.*unknown symbol 'nowhere'/);
  });

  it('reports duplicate labels', () => {
    expect(() => assemble('a:\nNOP\na:\nNOP')).toThrow(/Line 3.*duplicate symbol 'a'/);
    expect(() => assemble('org $F000\nWSYNC: NOP')).toThrow(/duplicate/);
  });

  it('reports out of range branches', () => {
    expect(() => assemble('org $F000\nBEQ far\n.fill 200, 0\nfar: NOP')).toThrow(/Line 2.*out of range/);
  });

  it('reports out of range bytes and addresses', () => {
    expect(() => assemble('org $F000\n.byte 300')).toThrow(/Line 2.*out of range/);
    expect(() => assemble('org $F000\nLDA #300')).toThrow(/Line 2.*out of range/);
    expect(() => assemble('org $F000\nLDA $10000')).toThrow(/out of range/);
  });

  it('reports invalid addressing modes and malformed expressions', () => {
    expect(() => assemble('org $F000\nSTA #1')).toThrow(/Line 2/);
    expect(() => assemble('org $F000\nLDA #(1+2')).toThrow(/Line 2.*missing '\)'/);
    expect(() => assemble('org $F000\nLDA #1 +')).toThrow(/Line 2/);
    expect(() => assemble('org $F000\nLDA #$')).toThrow(/Line 2/);
    expect(() => assemble('org $F000\nLDA #1/0')).toThrow(/division by zero/);
    expect(() => assemble('org $F000\nRTS $80')).toThrow(/Line 2/);
  });
});
