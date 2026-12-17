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

ROMs werden über „ROM laden“ oder per Drag & Drop geöffnet und bleiben im Browser. Ein kleines Demo-Spiel liegt bei.

| Eingabe | Standardtaste |
|---|---|
| Linker Joystick | Pfeiltasten, Feuer: Leertaste oder Strg |
| Rechter Joystick | W A S D, Feuer: F |
| Select / Reset | F1 / F2 |
| Schnell speichern / laden | F5 / F9 |
| Zurückspulen | Rücktaste gedrückt halten |
| Pause / Ton / Debugger | P / M / ^ |

Alle Tasten lassen sich in den Einstellungen ändern. Paddles laufen über Maus, Tasten oder Gamepad.

**Cartridges:** 2K, 4K, CV, F8, F6, F4 (jeweils auch mit SuperChip), FA, FE, E0, E7, 3F, 3E, UA, DPC.
**Nicht unterstützt:** Supercharger, DPC+, CDF und andere ARM-Cartridges.
**TV-Norm:** NTSC und PAL werden an der Zeilenzahl erkannt. SECAM muss von Hand gewählt werden, weil es sich im Timing nicht von PAL unterscheidet.

Aufbau und Timing-Modell: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
