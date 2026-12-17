; "Fang den Stern" - demo game for the emulator, 4K, NTSC (262 lines).
; Joystick moves the ship, fire doubles the speed, RESET clears the score.

P0X    = $80        ; horizontal position as passed to PosObject
P0Y    = $81        ; kernel line of the bottom sprite row
P1X    = $82
P1Y    = $83
P1DX   = $84
P1DY   = $85
SCORE  = $86        ; BCD
SOUND  = $87        ; frames left
RND    = $88
FRAME  = $89
NEXTG1 = $8A
DIGITS = $8B        ; 5 bytes
SPEED  = $90
TMP    = $91

HEIGHT = 8
FIELD  = 163        ; playfield kernel lines

        org $F000
start:  sei
        cld
        ldx #0
        txa
.clear: dex
        txs
        pha
        bne .clear
        lda #75
        sta P0X
        lda #40
        sta P0Y
        sta P1X
        lda #110
        sta P1Y
        lda #1
        sta P1DX
        sta P1DY
        lda #$5A
        sta RND
        lda #%00110001      ; reflected playfield, ball 8 pixels
        sta CTRLPF

frame:  lda #2
        sta VBLANK
        sta WSYNC
        sta VSYNC
        sta WSYNC
        sta WSYNC
        sta WSYNC
        lda #0
        sta VSYNC
        lda #43
        sta TIM64T

        inc FRAME
        jsr logic
        jsr digits
        lda P0X
        ldx #0
        jsr PosObject
        lda P1X
        ldx #1
        jsr PosObject
        sta WSYNC
        sta HMOVE
        sta CXCLR
.wait:  lda INTIM
        bne .wait
        sta WSYNC
        sta VBLANK          ; A = 0
        sta COLUBK

; --- score, 3 + 20 + 4 lines ------------------------------------------------
        lda #$1E
        sta COLUPF
        ldx #3
.top:   sta WSYNC
        dex
        bne .top
        ldy #4
.row:   ldx #4
.line:  sta WSYNC
        lda DIGITS,y
        sta PF1             ; left half
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        nop
        lda #0
        sta PF1             ; blank before the right half
        dex
        bne .line
        dey
        bpl .row
        sta WSYNC
        sta WSYNC
        lda #$FF            ; upper wall
        ldx #$24
        sta WSYNC
        stx COLUPF
        sta PF0
        sta PF1
        sta PF2
        sta WSYNC
        sta WSYNC
        lda #0
        ldx #$10
        ldy #FIELD

; --- one line kernel, 163 lines -------------------------------------------
        sta WSYNC
        stx PF0             ; side walls
        sta PF1
        sta PF2
        ldx #0
kernel: sta WSYNC
        sta GRP0
        stx GRP1
        lda sky,y
        sta COLUBK
        tya
        sec
        sbc P1Y
        cmp #HEIGHT
        bcc .draw1
        lda #0
        beq .set1
.draw1: tax
        lda star,x
.set1:  sta NEXTG1
        tya
        sec
        sbc P0Y
        cmp #HEIGHT
        bcc .draw0
        lda #0
        beq .set0
.draw0: tax
        lda ship,x
.set0:  ldx NEXTG1
        dey
        bne kernel

; --- overscan, 30 lines --------------------------------------------------
        sta WSYNC
        lda #2
        sta VBLANK
        lda #0
        sta GRP0
        sta GRP1
        sta PF0
        lda #35
        sta TIM64T
        jsr collide
        jsr sound
.over:  lda INTIM
        bne .over
        jmp frame

; A = position, X = object. The object ends up at A (players) or A-1 (missiles, ball).
PosObject:
        sec
        sta WSYNC
.div:   sbc #15
        bcs .div
        eor #7
        asl
        asl
        asl
        asl
        sta.w HMP0,x
        sta RESP0,x
        rts

logic:  lda #$48            ; colours
        sta COLUP0
        lda FRAME
        and #$0E
        ora #$18
        sta COLUP1
        lda SWCHB
        lsr
        bcs .noReset
        lda #0
        sta SCORE
.noReset:
        ldx #1
        bit INPT4
        bmi .slow
        ldx #2
.slow:  stx SPEED
        lda SWCHA
        sta TMP
        asl TMP             ; right
        bcs .notR
        lda P0X
        clc
        adc SPEED
        cmp #148
        bcs .notR
        sta P0X
        lda #0
        sta REFP0
.notR:  asl TMP             ; left
        bcs .notL
        lda P0X
        sec
        sbc SPEED
        cmp #8
        bcc .notL
        sta P0X
        lda #8
        sta REFP0
.notL:  asl TMP             ; down
        bcs .notD
        lda P0Y
        sec
        sbc SPEED
        cmp #3
        bcc .notD
        sta P0Y
.notD:  asl TMP             ; up
        bcs .notU
        lda P0Y
        clc
        adc SPEED
        cmp #FIELD-HEIGHT
        bcs .notU
        sta P0Y
.notU:
        lda P1X             ; star bounces off the walls
        clc
        adc P1DX
        sta P1X
        cmp #148
        bcs .flipX
        cmp #9
        bcs .moveY
.flipX: lda #0
        sec
        sbc P1DX
        sta P1DX
        clc
        adc P1X
        sta P1X
.moveY: lda P1Y
        clc
        adc P1DY
        sta P1Y
        cmp #FIELD-HEIGHT
        bcs .flipY
        cmp #4
        bcs .done
.flipY: lda #0
        sec
        sbc P1DY
        sta P1DY
        clc
        adc P1Y
        sta P1Y
.done:  rts

collide:
        lda RND             ; 8 bit LFSR
        lsr
        bcc .noEor
        eor #$B4
.noEor: sta RND
        bit CXPPMM
        bpl .miss
        sed
        clc
        lda SCORE
        adc #1
        sta SCORE
        cld
        lda #16
        sta SOUND
        lda RND
        and #$7F
        clc
        adc #10
        sta P1X
        lda RND
        lsr
        clc
        adc #8
        sta P1Y
.miss:  rts

sound:  lda SOUND
        beq .quiet
        dec SOUND
        lsr
        sta AUDV0
        lda SOUND
        sta AUDF0
        lda #4
        sta AUDC0
        rts
.quiet: sta AUDV0
        rts

digits: lda SCORE           ; combine both digits into 5 playfield bytes
        and #$0F
        sta TMP
        asl
        asl
        clc
        adc TMP
        tax                 ; low digit * 5
        lda SCORE
        lsr
        lsr
        lsr
        lsr
        sta TMP
        asl
        asl
        clc
        adc TMP
        tay                 ; high digit * 5
        lda #0
        sta TMP
.copy:  lda font,x
        lsr
        lsr
        lsr
        lsr
        ora font,y
        stx NEXTG1
        ldx TMP
        sta DIGITS,x
        ldx NEXTG1
        inx
        iny
        inc TMP
        lda TMP
        cmp #5
        bne .copy
        rts

        .align 256
sky:    .fill 14,$00
        .fill 24,$80
        .fill 24,$82
        .fill 24,$84
        .fill 24,$86
        .fill 24,$88
        .fill 30,$8A
ship:   .byte %10000000,%11100000,%11111110,%11111111,%11111110,%11100000,%10000000,%00000000
star:   .byte %00010000,%01010100,%00111000,%11111110,%00111000,%01010100,%00010000,%00000000

; digits bottom row first, high nibble
font:   .byte $E0,$A0,$A0,$A0,$E0
        .byte $E0,$40,$40,$C0,$40
        .byte $E0,$80,$E0,$20,$E0
        .byte $E0,$20,$E0,$20,$E0
        .byte $20,$20,$E0,$A0,$A0
        .byte $E0,$20,$E0,$80,$E0
        .byte $E0,$A0,$E0,$80,$E0
        .byte $20,$20,$20,$20,$E0
        .byte $E0,$A0,$E0,$A0,$E0
        .byte $E0,$20,$E0,$A0,$E0

        org $FFFC
        .word start
        .word start
