package qr

import (
	"strings"
	"testing"
)

func gfEval(poly []byte, x byte) byte {
	var y byte
	for _, c := range poly {
		y = gfMul(y, x) ^ c
	}
	return y
}

func TestReedSolomonZeroSyndrome(t *testing.T) {
	for _, spec := range specsM {
		data := make([]byte, spec.g1Data)
		for i := range data {
			data[i] = byte((i*17 + spec.version) & 0xff)
		}
		ec := rsRemainder(data, spec.ecPerBlock)
		if len(ec) != spec.ecPerBlock {
			t.Fatalf("v%d ec len=%d want %d", spec.version, len(ec), spec.ecPerBlock)
		}
		codeword := append(append([]byte(nil), data...), ec...)
		for i := 0; i < spec.ecPerBlock; i++ {
			if syn := gfEval(codeword, gfExp[i]); syn != 0 {
				t.Fatalf("v%d non-zero RS syndrome at root %d: %d", spec.version, i, syn)
			}
		}
	}
}

func TestEncodeAndRenderPortalURLs(t *testing.T) {
	urls := []string{
		"https://dingtu.noyapi.cn/device?user_code=ABCD-EFGH",
		"https://dingtu.noyapi.cn/console?tab=orders&focus=traffic_topup",
		"https://dingtu.noyapi.cn/console?tab=orders&focus=plans",
		strings.Repeat("A", 200),
	}
	for _, u := range urls {
		m, err := Encode(u)
		if err != nil {
			t.Fatalf("Encode(%q) failed: %v", u, err)
		}
		// Check top-left finder outer border (dark) and center (3x3 dark)
		for i := 0; i < 7; i++ {
			if !m.Modules[0][i] || !m.Modules[6][i] || !m.Modules[i][0] || !m.Modules[i][6] {
				t.Fatalf("broken finder border at %d for %q", i, u)
			}
		}
		for r := 2; r <= 4; r++ {
			for c := 2; c <= 4; c++ {
				if !m.Modules[r][c] {
					t.Fatalf("broken finder core at (%d,%d)", r, c)
				}
			}
		}
		// Dark module at (size-8, 8)
		if !m.Modules[m.Size-8][8] {
			t.Fatalf("missing dark module for v%d", m.Version)
		}
		// Timing pattern alternating
		for i := 8; i < m.Size-8; i++ {
			if m.Modules[6][i] != (i%2 == 0) {
				t.Fatalf("timing pattern mismatch at col %d", i)
			}
		}

		term, err := RenderTerminal(u, false)
		if err != nil || !strings.Contains(term, "█") {
			t.Fatalf("RenderTerminal failed for %q: %v", u, err)
		}
		ascii, err := RenderTerminal(u, true)
		if err != nil || !strings.Contains(ascii, "##") {
			t.Fatalf("RenderTerminal(ascii) failed for %q: %v", u, err)
		}
	}
}

func TestEncodeRejectsOversize(t *testing.T) {
	if _, err := Encode(strings.Repeat("X", 220)); err == nil {
		t.Fatalf("expected error for >213 bytes")
	}
}
