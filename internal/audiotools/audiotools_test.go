package audiotools

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestValidateDownloadURL_SSRF(t *testing.T) {
	bad := []string{
		"",
		"http://example.com/a.onnx",
		"file:///etc/passwd",
		"https://localhost/a.onnx",
		"https://localhost./a.onnx",
		"https://127.0.0.1/a.onnx",
		"https://0.1.2.3/a.onnx",
		"https://10.0.0.5/a.onnx",
		"https://100.100.100.200/latest/meta-data",
		"https://192.168.1.2/a.onnx",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/a.onnx",
		"https://[fe80::1%25eth0]/a.onnx",
		"https://mybox.local/a.onnx",
	}
	for _, u := range bad {
		if _, err := ValidateDownloadURL(u); err == nil {
			t.Fatalf("expected SSRF/URL rejection for %q", u)
		}
	}
	good := []string{
		"https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx",
		"https://hf-mirror.com/seanghay/uvr_models/resolve/main/Kim_Vocal_2.onnx",
	}
	for _, u := range good {
		if _, err := ValidateDownloadURL(u); err != nil {
			t.Fatalf("expected valid URL %q, got %v", u, err)
		}
	}
}

func TestValidateWavHeader_RejectsAdversarialInputs(t *testing.T) {
	// 1. SampleRate = 1 Hz (OOM amplification attack)
	sr1 := buildStereoTestWav(1, 100)
	if err := validateWavHeader(sr1); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for sr=1 Hz, got %v", err)
	}
	// 2. SampleRate = 0 Hz
	sr0 := buildStereoTestWav(44100, 0.1)
	binary.LittleEndian.PutUint32(sr0[24:28], 0)
	if err := validateWavHeader(sr0); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for sr=0 Hz, got %v", err)
	}
	// 3. Zero-sample WAV
	empty := buildStereoTestWav(44100, 0)
	if err := validateWavHeader(empty); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 0-sample WAV, got %v", err)
	}
	// 4. Valid 44.1 kHz WAV passes
	ok := buildStereoTestWav(44100, 0.25)
	if err := validateWavHeader(ok); err != nil {
		t.Fatalf("expected valid WAV to pass, got %v", err)
	}
}

func TestModelRegistryAndPathSafety(t *testing.T) {
	tmp := t.TempDir()
	mgr := NewManager(Options{DataDir: tmp})
	defer mgr.Close()

	// Import with path-traversal filename must sanitize safely inside modelsDir
	fakePayload := bytes.Repeat([]byte{0x08, 0x07, 0x12, 0x04}, 64)
	info, err := mgr.ImportOnnxFile("../../evil/../my_model.onnx", "vocal", bytes.NewReader(fakePayload))
	if err != nil {
		t.Fatalf("ImportOnnxFile failed: %v", err)
	}
	if info.ID != "my_model" {
		t.Fatalf("unexpected sanitized ID: %q", info.ID)
	}
	if filepath.Dir(info.FilePath) != mgr.modelsDir {
		t.Fatalf("escaped modelsDir: %s vs %s", info.FilePath, mgr.modelsDir)
	}

	models := mgr.ListModels()
	found := false
	for _, m := range models {
		if m.ID == "my_model" && m.Installed && m.SizeBytes == int64(len(fakePayload)) {
			found = true
		}
	}
	if !found {
		t.Fatalf("imported model not listed as installed")
	}

	if err := mgr.DeleteModel("my_model"); err != nil {
		t.Fatalf("DeleteModel failed: %v", err)
	}
	if _, err := os.Stat(info.FilePath); !os.IsNotExist(err) {
		t.Fatalf("expected deleted model file to be removed")
	}
}

// Low-level ONNX protobuf helpers for real onnxruntime unit tests without needing `onnx` pip package.
func pbVarint(v uint64) []byte {
	var out []byte
	for v >= 0x80 {
		out = append(out, byte(v&0x7f)|0x80)
		v >>= 7
	}
	return append(out, byte(v))
}
func pbLD(fieldNum int, payload []byte) []byte {
	tag := pbVarint(uint64(fieldNum<<3 | 2))
	return append(append(tag, pbVarint(uint64(len(payload)))...), payload...)
}
func pbVI(fieldNum int, v uint64) []byte {
	return append(pbVarint(uint64(fieldNum<<3|0)), pbVarint(v)...)
}
func pbTensorValueInfo(name string, dims []int64) []byte {
	var shape []byte
	for _, d := range dims {
		shape = append(shape, pbLD(1, pbVI(1, uint64(d)))...)
	}
	tensorType := append(pbVI(1, 1), pbLD(2, shape)...) // FLOAT=1
	return append(pbLD(1, []byte(name)), pbLD(2, pbLD(1, tensorType))...)
}

// buildTinyIdentityOnnx builds an Identity MDX-Net ONNX graph [1,4,dimF,dimT].
func buildTinyIdentityOnnx(dimF, dimT int64) []byte {
	node := append(append(pbLD(1, []byte("X")), pbLD(2, []byte("Y"))...), pbLD(4, []byte("Identity"))...)
	var graph []byte
	graph = append(graph, pbLD(1, node)...)
	graph = append(graph, pbLD(2, []byte("tiny_mdx"))...)
	graph = append(graph, pbLD(11, pbTensorValueInfo("X", []int64{1, 4, dimF, dimT}))...)
	graph = append(graph, pbLD(12, pbTensorValueInfo("Y", []int64{1, 4, dimF, dimT}))...)
	var model []byte
	model = append(model, pbVI(1, 7)...)
	model = append(model, pbLD(7, graph)...)
	model = append(model, pbLD(8, pbVI(2, 13))...)
	return model
}

// buildTinyBasicPitchOnnx builds a synthetic ONNX matching Spotify `icassp_2022/nmp.onnx`:
// Input: `serving_default_input_2:0` float32[1, 43844, 1]
// Outputs:
//   - StatefulPartitionedCall:0 float32[1, 172, 264] (contour - planted bogus activity at bin 5)
//   - StatefulPartitionedCall:1 float32[1, 172, 88]  (note    - planted C4 MIDI 60 at bin 39)
//   - StatefulPartitionedCall:2 float32[1, 172, 88]  (onset   - planted C4 MIDI 60 at bin 39)
func buildTinyBasicPitchOnnx() []byte {
	makeConstNode := func(outName string, dims []int64, activeBin int) []byte {
		total := int(dims[0] * dims[1] * dims[2])
		raw := make([]byte, total*4)
		cols := int(dims[2])
		for f := 20; f < 50; f++ {
			idx := f*cols + activeBin
			binary.LittleEndian.PutUint32(raw[idx*4:(idx+1)*4], math.Float32bits(0.95))
		}
		// TensorProto { dims=1, data_type=2 (FLOAT=1), raw_data=9 }
		var tp []byte
		for _, d := range dims {
			tp = append(tp, pbVI(1, uint64(d))...)
		}
		tp = append(tp, pbVI(2, 1)...)
		tp = append(tp, pbLD(9, raw)...)
		// AttributeProto { name=1 "value", t=5 TensorProto, type=20 (TENSOR=4) }
		var attr []byte
		attr = append(attr, pbLD(1, []byte("value"))...)
		attr = append(attr, pbLD(5, tp)...)
		attr = append(attr, pbVI(20, 4)...)
		// NodeProto { output=2, op_type=4 "Constant", attribute=5 }
		var nd []byte
		nd = append(nd, pbLD(2, []byte(outName))...)
		nd = append(nd, pbLD(4, []byte("Constant"))...)
		nd = append(nd, pbLD(5, attr)...)
		return nd
	}

	var graph []byte
	graph = append(graph, pbLD(1, makeConstNode("StatefulPartitionedCall:0", []int64{1, 172, 264}, 5))...)
	graph = append(graph, pbLD(1, makeConstNode("StatefulPartitionedCall:1", []int64{1, 172, 88}, 39))...)
	graph = append(graph, pbLD(1, makeConstNode("StatefulPartitionedCall:2", []int64{1, 172, 88}, 39))...)
	graph = append(graph, pbLD(2, []byte("tiny_basic_pitch"))...)
	graph = append(graph, pbLD(11, pbTensorValueInfo("serving_default_input_2:0", []int64{1, 43844, 1}))...)
	graph = append(graph, pbLD(12, pbTensorValueInfo("StatefulPartitionedCall:0", []int64{1, 172, 264}))...)
	graph = append(graph, pbLD(12, pbTensorValueInfo("StatefulPartitionedCall:1", []int64{1, 172, 88}))...)
	graph = append(graph, pbLD(12, pbTensorValueInfo("StatefulPartitionedCall:2", []int64{1, 172, 88}))...)

	var model []byte
	model = append(model, pbVI(1, 7)...)
	model = append(model, pbLD(7, graph)...)
	model = append(model, pbLD(8, pbVI(2, 13))...)
	return model
}

func buildStereoTestWav(sr int, durSec float64) []byte {
	n := int(float64(sr) * durSec)
	dataLen := n * 4
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataLen))
	buf.WriteString("WAVEfmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sr))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sr*4))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(4))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataLen))
	for i := 0; i < n; i++ {
		s := 0.3 * math.Sin(2*math.Pi*440*float64(i)/float64(sr))
		v := int16(s * 32767)
		_ = binary.Write(&buf, binary.LittleEndian, v)
		_ = binary.Write(&buf, binary.LittleEndian, v)
	}
	return buf.Bytes()
}

func TestWorkerProbeAndSyntheticOnnxSeparateAndBasicPitch(t *testing.T) {
	// Include non-ASCII Chinese directory name to regress Windows cp936/UTF-8 stdin safety (Finding #4)
	tmp := filepath.Join(t.TempDir(), "李张三_模型")
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(Options{DataDir: tmp, IdleTimeout: 10 * time.Second})
	defer mgr.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	st := mgr.Status(ctx, true)
	if !st.Available {
		t.Skipf("Python/onnxruntime not available in this environment: %s", st.RuntimeHint)
	}

	// 1. MDX-Net Separation with synthetic Identity ONNX [1, 4, 256, 32]
	modelBytes := buildTinyIdentityOnnx(256, 32)
	customPath := filepath.Join(mgr.modelsDir, "tiny-mdx-test.onnx")
	if err := os.WriteFile(customPath, modelBytes, 0o644); err != nil {
		t.Fatalf("write custom onnx failed: %v", err)
	}
	_ = mgr.writeMetaFile(ModelInfo{
		ID:         "tiny-mdx-test",
		Name:       "Tiny Test MDX",
		Category:   "custom",
		NFft:       512,
		Hop:        128,
		DimF:       256,
		DimT:       32,
		Compensate: 1.0,
		TargetStem: "vocals",
	})

	wav := buildStereoTestWav(44100, 0.5)
	res, err := mgr.Separate(ctx, wav, SeparateRequest{
		Mode:          "custom",
		CustomModelID: "tiny-mdx-test",
	})
	if err != nil {
		t.Fatalf("Separate with synthetic ONNX failed: %v", err)
	}
	if len(res.Stems) != 2 {
		t.Fatalf("expected 2 stems, got %d", len(res.Stems))
	}
	zr, err := zip.NewReader(bytes.NewReader(res.ZipBytes), int64(len(res.ZipBytes)))
	if err != nil {
		t.Fatalf("invalid output stems ZIP: %v", err)
	}
	names := map[string]bool{}
	for _, f := range zr.File {
		names[f.Name] = true
	}
	if !names["manifest.json"] || !names["vocals.wav"] || !names["instrumental.wav"] {
		t.Fatalf("missing expected ZIP entries: %v", names)
	}

	// 2. Basic Pitch 3-output ONNX regression (Finding #1 & #2):
	// Must ignore 264-bin contour at :0 (planted bin 5 -> midi 26) and decode C4 (midi 60) from :1/:2,
	// with all note timestamps strictly <= durationSec!
	bpBytes := buildTinyBasicPitchOnnx()
	bpPath := filepath.Join(mgr.modelsDir, "basic-pitch-onnx.onnx")
	if err := os.WriteFile(bpPath, bpBytes, 0o644); err != nil {
		t.Fatalf("write synthetic basic-pitch onnx failed: %v", err)
	}
	wav2s := buildStereoTestWav(22050, 2.0)
	bpRes, err := mgr.TranscribeBasicPitch(ctx, wav2s, 0.5, 0.3, 50)
	if err != nil {
		t.Fatalf("TranscribeBasicPitch failed: %v", err)
	}
	if len(bpRes.Notes) == 0 {
		t.Fatalf("expected C4 note from Basic Pitch synthetic ONNX, got 0 notes")
	}
	for _, nt := range bpRes.Notes {
		if nt.Midi != 60 {
			t.Fatalf("Basic Pitch mapped wrong output tensor! expected midi=60 (C4), got midi=%d (contour leak?)", nt.Midi)
		}
		if nt.EndSec > bpRes.DurationSec+0.001 {
			t.Fatalf("Basic Pitch note endSec=%v exceeded durationSec=%v", nt.EndSec, bpRes.DurationSec)
		}
	}

	// 3. Cancelled context must abort promptly without killing/poisoning future calls (Finding #5)
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if _, err := mgr.Separate(cctx, wav, SeparateRequest{Mode: "custom", CustomModelID: "tiny-mdx-test"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	// Verify warm worker still healthy right after cancelled caller
	if _, err := mgr.Separate(ctx, wav, SeparateRequest{Mode: "custom", CustomModelID: "tiny-mdx-test"}); err != nil {
		t.Fatalf("worker poisoned by pre-cancelled caller: %v", err)
	}
}
