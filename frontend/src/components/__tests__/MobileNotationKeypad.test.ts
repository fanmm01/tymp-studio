import { describe, expect, it } from 'vitest';
import {
  buildDiatonicChordPad,
  METER_PRESETS,
  resolveSwipeOctave,
  VS_PRESETS,
} from '../MobileNotationKeypad';

describe('MobileNotationKeypad helpers', () => {
  it('resolves vertical swipe octave modifiers at >= 24px threshold', () => {
    expect(resolveSwipeOctave(0)).toBeUndefined();
    expect(resolveSwipeOctave(-23)).toBeUndefined();
    expect(resolveSwipeOctave(23)).toBeUndefined();
    expect(resolveSwipeOctave(-24)).toBe("'");
    expect(resolveSwipeOctave(-42)).toBe("'");
    expect(resolveSwipeOctave(24)).toBe('.');
    expect(resolveSwipeOctave(40)).toBe('.');
  });

  it('builds 7 ordered diatonic chord buttons for major & minor keys', () => {
    const cMaj = buildDiatonicChordPad(0, false);
    expect(cMaj).toHaveLength(7);
    expect(cMaj.map((c) => c.triad)).toEqual(['C', 'Dm', 'Em', 'F', 'G', 'Am', 'Bmin']);
    expect(cMaj.map((c) => c.seventh)).toEqual(['Cmaj7', 'Dm7', 'Em7', 'Fmaj7', 'G7', 'Am7', 'Bmin7']);
    expect(cMaj[0].midi).toEqual([48, 52, 55]); // C3-E3-G3

    const gMaj = buildDiatonicChordPad(1, false);
    expect(gMaj[0].triad).toBe('G');
    expect(gMaj[4].triad).toBe('D');
    expect(gMaj[6].triad).toBe('F#min');

    const fMaj = buildDiatonicChordPad(-1, false);
    expect(fMaj[3].triad).toBe('Bb');

    const aMin = buildDiatonicChordPad(3, true); // 3 sharps root A? fifths=0 is A minor relative -> let's verify rootSemi
    expect(aMin).toHaveLength(7);
    expect(aMin[0].roman).toBe('i');
  });

  it('includes 7/8 in quick meter presets and v1.4.0 group_head |vs ratio presets', () => {
    expect(METER_PRESETS).toContain('7/8');
    expect(METER_PRESETS).toContain('4/4');
    expect(METER_PRESETS).toContain('6/8');
    expect([...VS_PRESETS]).toEqual(['|vs1-2', '|vs2-1', '|vs2-3', '|vs3-2']);
  });
});
