package engine_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"tymp-studio/internal/engine"
)

type astOut struct {
	Voices []struct {
		Notes []struct {
			Midi   int  `json:"midi"`
			IsRest bool `json:"isRest"`
		} `json:"notes"`
	} `json:"voices"`
}

func parseMidis(t *testing.T, eng *engine.Engine, score string) []int {
	t.Helper()
	raw, err := eng.ParseAST(context.Background(), score, true)
	if err != nil {
		t.Fatalf("ParseAST failed: %v\n%s", err, score)
	}
	var a astOut
	if err := json.Unmarshal(raw, &a); err != nil {
		t.Fatalf("unmarshal AST: %v", err)
	}
	if len(a.Voices) == 0 {
		t.Fatalf("no voices parsed:\n%s", score)
	}
	var midis []int
	for _, n := range a.Voices[0].Notes {
		if !n.IsRest {
			midis = append(midis, n.Midi)
		}
	}
	return midis
}

func TestDegree8StrictlyEquivalentToOnePrimeAcrossAllPredecessorsAndModifiers(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()

	makeScore := func(key, aux, music string) string {
		return fmt.Sprintf("Test by U\ninstruments: PNO\n#timestamp:     |||   .   .   .   |   .   .   .   |\n{ |4/4 |=%s |vb120 }||\n                ||%s\n/*LV*/ >4       ||%s\n}               ||\n", key, aux, music)
	}

	// 1. Exhaustive check across ALL 7 predecessor degrees (1..7) and ALL modifier combos (plain, ', '', ., ..)
	// Critical regression: for prev in {4, 5, 6}, plain `1` ALREADY equals `1'` (C5); `8` MUST equal `1'` (C5), NEVER `1''` (C6)!
	for _, key := range []string{"C", "G", "bA", "Am"} {
		for prev := 1; prev <= 7; prev++ {
			cases := []struct {
				name  string
				rhs8  string
				rhs1p string
			}{
				{"plain", fmt.Sprintf("%d   8   ", prev), fmt.Sprintf("%d   1'  ", prev)},
				{"prime", fmt.Sprintf("%d   8'  ", prev), fmt.Sprintf("%d   1'' ", prev)},
				{"dot", fmt.Sprintf("%d   8.  ", prev), fmt.Sprintf("%d   1   ", prev)},
				{"dotdot", fmt.Sprintf("%d   8.. ", prev), fmt.Sprintf("%d   1.  ", prev)},
				{"tuplet", fmt.Sprintf("%d   %%%d82", prev, prev), fmt.Sprintf("%d   %%%d12", prev, prev)}, // handled with aux below
			}
			for _, tc := range cases[:4] {
				m8 := parseMidis(t, eng, makeScore(key, "", tc.rhs8))
				m1p := parseMidis(t, eng, makeScore(key, "", tc.rhs1p))
				if len(m8) != 2 || len(m1p) != 2 || m8[0] != m1p[0] || m8[1] != m1p[1] {
					t.Fatalf("key=%s prev=%d case=%s: 8(%q)=%v != 1'(%q)=%v",
						key, prev, tc.name, tc.rhs8, m8, tc.rhs1p, m1p)
				}
			}

			// Aux-row ' and . above 8 must match inline 1'' and 1 respectively (verifies apply_aux_note + rechain_voice)
			mAuxPrime := parseMidis(t, eng, makeScore(key, "    '", fmt.Sprintf("%d   8   ", prev)))
			mOnePP := parseMidis(t, eng, makeScore(key, "", fmt.Sprintf("%d   1'' ", prev)))
			if len(mAuxPrime) != 2 || mAuxPrime[1] != mOnePP[1] {
				t.Fatalf("key=%s prev=%d aux ' above 8: got %v, want %v (1'')", key, prev, mAuxPrime, mOnePP)
			}

			mAuxDot := parseMidis(t, eng, makeScore(key, "    .", fmt.Sprintf("%d   8   ", prev)))
			mOnePlain := parseMidis(t, eng, makeScore(key, "", fmt.Sprintf("%d   1   ", prev)))
			if len(mAuxDot) != 2 || mAuxDot[1] != mOnePlain[1] {
				t.Fatalf("key=%s prev=%d aux . above 8: got %v, want %v (1)", key, prev, mAuxDot, mOnePlain)
			}

			// Tuplet % with 8 must match % with 1 + aux ' (exact full MIDI sequence including tied tail)
			mTup8 := parseMidis(t, eng, makeScore(key, "", fmt.Sprintf("%d   %%%d82", prev, prev)))
			mTup1p := parseMidis(t, eng, makeScore(key, "      '", fmt.Sprintf("%d   %%%d12", prev, prev)))
			if len(mTup8) < 4 || len(mTup8) != len(mTup1p) {
				t.Fatalf("key=%s prev=%d tuplet 8=%v != tuplet 1'=%v", key, prev, mTup8, mTup1p)
			}
			for i := range mTup8 {
				if mTup8[i] != mTup1p[i] {
					t.Fatalf("key=%s prev=%d tuplet idx=%d: 8=%v != 1'=%v", key, prev, i, mTup8, mTup1p)
				}
			}
		}
	}

	// 2. Concrete sanity values in C Major (>4):
	// 4->8 = F4(65)->C5(72), 5->8 = G4(67)->C5(72), 6->8 = A4(69)->C5(72) (previously buggy 84/C6!)
	// 1->8 = C4(60)->C5(72), 2->8 = D4(62)->C5(72), 3->8 = E4(64)->C5(72), 7->8 = B4(71)->C6(84)
	concrete := map[string][]int{
		"1   8   ": {60, 72},
		"2   8   ": {62, 72},
		"3   8   ": {64, 72},
		"4   8   ": {65, 72},
		"5   8   ": {67, 72},
		"6   8   ": {69, 72},
		"7   8   ": {71, 84},
	}
	for mus, want := range concrete {
		got := parseMidis(t, eng, makeScore("C", "", mus))
		if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
			t.Fatalf("C Major %q: got %v, want %v", mus, got, want)
		}
	}

	// 3. First note without anchor: >4 || 8 === >4 || 1' (both C5 = 72)
	mFirst8 := parseMidis(t, eng, makeScore("C", "", "8   5   "))
	mFirst1p := parseMidis(t, eng, makeScore("C", "", "1'  5   "))
	if len(mFirst8) != 2 || mFirst8[0] != 72 || mFirst8[0] != mFirst1p[0] || mFirst8[1] != mFirst1p[1] {
		t.Fatalf("first note 8=%v != 1'=%v", mFirst8, mFirst1p)
	}

	// 4. Fixed accidental |@[1+] must apply equally to 8 and 1'
	mFixed8 := parseMidis(t, eng, makeScore("C", "|@[1+]", "5   8   "))
	mFixed1p := parseMidis(t, eng, makeScore("C", "|@[1+]", "5   1'  "))
	if len(mFixed8) != 2 || mFixed8[1] != 73 || mFixed8[1] != mFixed1p[1] {
		t.Fatalf("fixed accidental |@[1+] on 8=%v != 1'=%v (expected C#5=73)", mFixed8, mFixed1p)
	}
}
