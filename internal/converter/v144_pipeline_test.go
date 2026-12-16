package converter

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestV144_P2_5_ExportRejectsUnknownFormatBeforeMkdirAll(t *testing.T) {
	base := t.TempDir()
	dstPath := filepath.Join(base, "must_not_be_created", "nested", "out.bin")
	p := New(nil, nil, "")
	_, err := p.ExportToFileEx(context.Background(), "Demo", ExportRequest{
		Format: "bogus_evil_format",
	}, dstPath)
	if err == nil {
		t.Fatal("P2-5: expected Export to reject unsupported format")
	}
	if _, statErr := os.Stat(filepath.Join(base, "must_not_be_created")); !os.IsNotExist(statErr) {
		t.Fatalf("P2-5: Export created OutDir before validating format")
	}
}

func TestV144_P2_12_MirrorMsczDynamicsScopedToStaff1Measure1AndStripsEid(t *testing.T) {
	mscx := `<?xml version="1.0" encoding="UTF-8"?>
<museScore version="4.40">
  <Score>
    <Staff id="1">
      <Measure>
        <voice>
          <Dynamic>
            <subtype>mf</subtype>
            <eid>EID_STAFF1_M1</eid>
          </Dynamic>
          <Chord><durationType>whole</durationType></Chord>
        </voice>
      </Measure>
      <Measure>
        <voice>
          <Dynamic>
            <subtype>ff</subtype>
            <eid>EID_STAFF1_M2</eid>
          </Dynamic>
        </voice>
      </Measure>
    </Staff>
    <Staff id="2">
      <Measure>
        <voice>
          <Chord><durationType>whole</durationType></Chord>
        </voice>
      </Measure>
    </Staff>
    <Staff id="3">
      <Measure>
        <voice>
          <Dynamic>
            <subtype>pp</subtype>
            <eid>EID_STAFF3_EXISTING</eid>
          </Dynamic>
          <Chord><durationType>whole</durationType></Chord>
        </voice>
      </Measure>
    </Staff>
  </Score>
</museScore>`

	dir := t.TempDir()
	msczPath := filepath.Join(dir, "test.mscz")
	writeZip := func(p, xmlContent string) {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		fw, _ := zw.Create("score.mscx")
		_, _ = fw.Write([]byte(xmlContent))
		_ = zw.Close()
		if err := os.WriteFile(p, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	readZipXml := func(p string) string {
		zr, err := zip.OpenReader(p)
		if err != nil {
			t.Fatal(err)
		}
		defer zr.Close()
		for _, f := range zr.File {
			if strings.HasSuffix(f.Name, ".mscx") {
				rc, _ := f.Open()
				b, _ := io.ReadAll(rc)
				_ = rc.Close()
				return string(b)
			}
		}
		t.Fatal("missing .mscx")
		return ""
	}

	writeZip(msczPath, mscx)
	if err := mirrorMsczDynamics(msczPath); err != nil {
		t.Fatalf("mirrorMsczDynamics failed: %v", err)
	}
	got := readZipXml(msczPath)

	// Staff 2 Measure 1 must receive Staff 1 Measure 1's mf dynamic WITHOUT <eid>.
	s2Idx := strings.Index(got, `<Staff id="2">`)
	s3Idx := strings.Index(got, `<Staff id="3">`)
	s2Body := got[s2Idx:s3Idx]
	if !strings.Contains(s2Body, "<subtype>mf</subtype>") {
		t.Fatalf("P2-12: Staff 2 Measure 1 did not receive mf dynamic:\n%s", s2Body)
	}
	if strings.Contains(s2Body, "<eid>") || strings.Contains(s2Body, "EID_STAFF1_M1") {
		t.Fatalf("P2-12: Staff 2 inherited duplicate <eid>:\n%s", s2Body)
	}
	// Staff 3 already had <Dynamic>pp</Dynamic> -> must NOT get a duplicate mf dynamic!
	s3Body := got[s3Idx:]
	if strings.Count(s3Body, "<Dynamic>") != 1 || !strings.Contains(s3Body, "<subtype>pp</subtype>") {
		t.Fatalf("P2-12: Staff 3 existing dynamic was duplicated or overwritten:\n%s", s3Body)
	}

	// Case 2: Staff 1 has NO Measure-1 dynamic, only a Measure-2 dynamic -> must NOT mirror M2 to Staff 2 M1!
	mscxNoM1 := strings.Replace(mscx, "<Dynamic>\n            <subtype>mf</subtype>\n            <eid>EID_STAFF1_M1</eid>\n          </Dynamic>", "", 1)
	msczPath2 := filepath.Join(dir, "test2.mscz")
	writeZip(msczPath2, mscxNoM1)
	if err := mirrorMsczDynamics(msczPath2); err != nil {
		t.Fatalf("mirrorMsczDynamics (no M1 dyn) failed: %v", err)
	}
	got2 := readZipXml(msczPath2)
	s2Idx2 := strings.Index(got2, `<Staff id="2">`)
	s3Idx2 := strings.Index(got2, `<Staff id="3">`)
	if strings.Contains(got2[s2Idx2:s3Idx2], "<Dynamic>") {
		t.Fatalf("P2-12: Measure 2 dynamic leaked into Staff 2 Measure 1:\n%s", got2[s2Idx2:s3Idx2])
	}
}

func TestV144_P2_11_And_P3_2_SMFMixedDenomAndLowBPMClamp(t *testing.T) {
	// P3-2: bpm = 2.0 would compute uspq = 30,000,000 > 0xFFFFFF (16,777,215), previously truncating to 24-bit garbage!
	// P2-11: mixed denominator notes in same grpId must advance monotonically without backward overlap.
	ast := map[string]any{
		"timeSegs": []map[string]any{{
			"work": 0, "startCol": 0, "beats": 4, "beatType": 4, "tempo": 2.0, "tempoValid": true,
		}},
		"voices": []map[string]any{{
			"workIdx": 0, "kind": 0, "program": 1, "isEmpty": false,
			"notes": []map[string]any{
				{"col": 0, "dur": 1, "durNum": 15, "durDen": 1, "grpId": 1, "grpOrd": 0, "midi": 60},
				{"col": 0, "dur": 1, "durNum": 10, "durDen": 3, "grpId": 1, "grpOrd": 1, "midi": 62},
				{"col": 0, "dur": 1, "durNum": 10, "durDen": 3, "grpId": 1, "grpOrd": 2, "midi": 64},
				{"col": 0, "dur": 1, "durNum": 10, "durDen": 3, "grpId": 1, "grpOrd": 3, "midi": 65},
				{"col": 0, "dur": 1, "durNum": 15, "durDen": 1, "grpId": 1, "grpOrd": 4, "midi": 67},
			},
		}},
	}
	raw, _ := json.Marshal(ast)
	smf, err := BuildSMFFromASTForWork(raw, 0)
	if err != nil {
		t.Fatalf("BuildSMFFromASTForWork failed: %v", err)
	}
	// P3-2: Find FF 51 03 tempo event and verify it is clamped to FF FF FF (0xFFFFFF), never wrapped.
	tempoSig := []byte{0xff, 0x51, 0x03, 0xff, 0xff, 0xff}
	if !bytes.Contains(smf, tempoSig) {
		t.Fatalf("P3-2: expected 2.0 BPM tempo meta event clamped to 0xFFFFFF")
	}

	// P2-11: Decode note track (Track 1) and verify all 5 NoteOn ticks are strictly ascending!
	firstMTrk := bytes.Index(smf, []byte("MTrk"))
	secondMTrk := bytes.Index(smf[firstMTrk+4:], []byte("MTrk"))
	if secondMTrk < 0 {
		t.Fatal("missing Track 1 MTrk")
	}
	trkStart := firstMTrk + 4 + secondMTrk + 8 // skip "MTrk" + 4-byte length
	trk := smf[trkStart:]
	pos := 0
	absTick := 0
	var noteOnTicks []int
	var noteOnPitches []byte
	for pos < len(trk) {
		delta := 0
		for {
			b := trk[pos]
			pos++
			delta = (delta << 7) | int(b&0x7f)
			if b&0x80 == 0 {
				break
			}
		}
		absTick += delta
		if pos >= len(trk) {
			break
		}
		st := trk[pos]
		pos++
		if st == 0xff {
			_ = trk[pos]
			pos++
			ln := int(trk[pos])
			pos += 1 + ln
		} else if st&0xf0 == 0xc0 {
			pos++
		} else if st&0xf0 == 0x90 {
			noteOnTicks = append(noteOnTicks, absTick)
			noteOnPitches = append(noteOnPitches, trk[pos])
			pos += 2
		} else if st&0xf0 == 0x80 {
			pos += 2
		}
	}
	if len(noteOnTicks) != 5 {
		t.Fatalf("P2-11: expected 5 NoteOn events, got %d", len(noteOnTicks))
	}
	for i := 1; i < len(noteOnTicks); i++ {
		if noteOnTicks[i] <= noteOnTicks[i-1] {
			t.Fatalf("P2-11: non-monotonic NoteOn ticks: %v (pitches=%v)", noteOnTicks, noteOnPitches)
		}
	}
	// Note 4 (G4, pitch 67) must start at tick (15 + 10) * 8 = 200 (not tick 0 or 120)!
	if noteOnTicks[4] < 198 || noteOnTicks[4] > 202 {
		t.Fatalf("P2-11: expected 5th note onset near tick 200, got %d (all=%v)", noteOnTicks[4], noteOnTicks)
	}
}
