# Atari 2600 im Browser

Zyklengenauer Atari-2600-Emulator in TypeScript, ohne Laufzeit-Abhängigkeiten.

**Online spielen:** https://trapanotto.github.io/atari2600/

```
npm install
npm run dev      # Entwicklungsserver auf http://localhost:5173
npm run build    # Typprüfung und statischer Build nach dist/
npm test         # alle Tests
npm run demo     # demo/demo.asm nach public/demo.a26 assemblieren
```

ROMs werden über „ROM laden“ oder per Drag & Drop geöffnet und bleiben im Browser. Die letzten zwölf Module und ihre Breakpoints merkt sich der Browser lokal. Ein kleines Demo-Spiel liegt bei.

| Eingabe | Standardtaste |
|---|---|
| Linker Joystick | Pfeiltasten, Feuer: Leertaste oder Strg |
| Rechter Joystick | W A S D, Feuer: F |
| Select / Reset | F1 / F2 |
| Schnell speichern / laden | F5 / F9 |
| Zurückspulen | Rücktaste gedrückt halten |
| Pause / Ton / Debugger | P / M / ^ |

Alle Tasten lassen sich in den Einstellungen ändern. Paddles laufen gleichzeitig über Maus, Tasten und Gamepads. Welches Gerät welches Paddle steuert, ist einstellbar.

**Controller:** Joystick, Paddles, Driving Controller, Tastenfeld, Trackball (CX22), Atari-ST- und Amiga-Maus, Lightgun (XG-1). Die Wahl wird je Modul gemerkt.

**Cartridges**

- Automatisch erkannt: 2K, 4K, CV, F8, F6, F4 (auch mit SuperChip), FA, FE, E0, E7, 3F, 3E, 3E+, UA, DPC, DF, BF, EF (auch mit SuperChip), F0, Supercharger, DPC+, CDF/CDFJ/CDFJ+
- Von Hand zu wählen, weil ein sicheres Merkmal fehlt: 03E0, 0840, 0FA0, FC, MDM, SB, WF8, X07 sowie meist JANE und WD
- Der Supercharger nutzt ein eigenes Ersatz-BIOS und lädt ohne Ladebildschirm.
- CDF, CDFJ und CDFJ+ sind bisher nur mit künstlichen Testabbildern geprüft, nicht mit echten Spielen.

**TV-Norm:** NTSC und PAL werden an der Zeilenzahl erkannt. SECAM unterscheidet sich im Timing nicht von PAL. Es wird nur erkannt, wenn der Dateiname die Norm nennt, etwa „Spiel (SECAM).bin“, und lässt sich sonst von Hand wählen.

## Externe Tests

`node scripts/external-tests.mjs` prüft den Emulator gegen freie Testsammlungen. Sie liegen nicht im Repository, sondern werden in `tests/external/` erwartet:

- `sst`: [SingleStepTests/65x02](https://github.com/SingleStepTests/65x02), Buszugriffe und Register je Takt für alle Opcodes
- `vcs`: [missingno-vcs-tests](https://github.com/ajoneil/missingno-vcs-tests), Test-ROMs für TIA, RIOT, Kollisionen und Cartridges
- `ts`: Bildvergleich der TIA-Test-ROMs von [6502.ts](https://github.com/6502ts/6502.ts) mit diesem Emulator als Referenz. Das npm-Paket `6502.ts` wird in `tests/external/ref6502ts/` oder über die Umgebungsvariable `REF_6502TS` erwartet und ist keine Abhängigkeit des Projekts.

Ein Filter grenzt die Auswahl ein, zum Beispiel `node scripts/external-tests.mjs vcs tia-timing`.

Aufbau und Timing-Modell: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

Das TIA-Modell und Teile der Cartridge-Unterstützung orientieren sich am Emulator [missingno](https://github.com/ajoneil/missingno) (MIT-Lizenz), siehe [Lizenzhinweis](public/THIRD_PARTY_NOTICES.txt).

## Lizenz

[MIT](LICENSE)
