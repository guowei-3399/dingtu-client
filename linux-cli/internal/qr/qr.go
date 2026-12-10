package qr

import (
	"errors"
	"strings"
)

// Clean-room ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..10).
// Max payload is 213 UTF-8 bytes, sufficient for short portal & device verification URLs.

type versionSpec struct {
	version       int
	size          int
	dataCodewords int
	ecPerBlock    int
	g1Blocks      int
	g1Data        int
	g2Blocks      int
	g2Data        int
	remainderBits int
	alignCenters  []int
}

// ISO/IEC 18004 EC Level M specifications for versions 1..10.
var specsM = []versionSpec{
	{version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, remainderBits: 0, alignCenters: nil},
	{version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, remainderBits: 7, alignCenters: []int{6, 18}},
	{version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, remainderBits: 7, alignCenters: []int{6, 22}},
	{version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, remainderBits: 7, alignCenters: []int{6, 26}},
	{version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, remainderBits: 7, alignCenters: []int{6, 30}},
	{version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, remainderBits: 7, alignCenters: []int{6, 34}},
	{version: 7, size: 45, dataCodewords: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, remainderBits: 0, alignCenters: []int{6, 22, 38}},
	{version: 8, size: 49, dataCodewords: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, remainderBits: 0, alignCenters: []int{6, 24, 42}},
	{version: 9, size: 53, dataCodewords: 182, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, remainderBits: 0, alignCenters: []int{6, 26, 46}},
	{version: 10, size: 57, dataCodewords: 216, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, remainderBits: 0, alignCenters: []int{6, 28, 50}},
}

var gfExp [512]byte
var gfLog [256]byte

func init() {
	x := 1
	for i := 0; i < 255; i++ {
		gfExp[i] = byte(x)
		gfLog[x] = byte(i)
		x <<= 1
		if x&0x100 != 0 {
			x ^= 0x11d
		}
	}
	for i := 255; i < 512; i++ {
		gfExp[i] = gfExp[i-255]
	}
}

func gfMul(a, b byte) byte {
	if a == 0 || b == 0 {
		return 0
	}
	return gfExp[int(gfLog[a])+int(gfLog[b])]
}

func rsGeneratorPoly(degree int) []byte {
	gen := []byte{1}
	for i := 0; i < degree; i++ {
		next := make([]byte, len(gen)+1)
		factor := gfExp[i]
		for j := 0; j < len(gen); j++ {
			next[j] ^= gen[j]
			next[j+1] ^= gfMul(gen[j], factor)
		}
		gen = next
	}
	return gen
}

func rsRemainder(data []byte, ecLen int) []byte {
	gen := rsGeneratorPoly(ecLen)
	rem := make([]byte, ecLen)
	for _, b := range data {
		lead := b ^ rem[0]
		copy(rem, rem[1:])
		rem[ecLen-1] = 0
		if lead != 0 {
			for j := 0; j < ecLen; j++ {
				rem[j] ^= gfMul(gen[j+1], lead)
			}
		}
	}
	return rem
}

type Matrix struct {
	Version int
	Size    int
	Modules [][]bool // true = dark, false = light
}

func selectVersion(payloadLen int) (versionSpec, error) {
	for _, s := range specsM {
		countBits := 8
		if s.version >= 10 {
			countBits = 16
		}
		capBytes := (s.dataCodewords*8 - 4 - countBits) / 8
		if payloadLen <= capBytes {
			return s, nil
		}
	}
	return versionSpec{}, errors.New("QR payload exceeds 213-byte limit")
}

func encodeDataCodewords(payload []byte, spec versionSpec) []byte {
	bits := make([]byte, 0, spec.dataCodewords*8)
	appendBits := func(val, count int) {
		for i := count - 1; i >= 0; i-- {
			bits = append(bits, byte((val>>i)&1))
		}
	}
	// Byte mode indicator 0100
	appendBits(0b0100, 4)
	if spec.version >= 10 {
		appendBits(len(payload), 16)
	} else {
		appendBits(len(payload), 8)
	}
	for _, b := range payload {
		appendBits(int(b), 8)
	}
	maxBits := spec.dataCodewords * 8
	for i := 0; i < 4 && len(bits) < maxBits; i++ {
		bits = append(bits, 0)
	}
	for len(bits)%8 != 0 {
		bits = append(bits, 0)
	}
	out := make([]byte, 0, spec.dataCodewords)
	for i := 0; i < len(bits); i += 8 {
		var v byte
		for j := 0; j < 8; j++ {
			v = (v << 1) | bits[i+j]
		}
		out = append(out, v)
	}
	pad := []byte{0xEC, 0x11}
	for idx := 0; len(out) < spec.dataCodewords; idx++ {
		out = append(out, pad[idx%2])
	}
	return out
}

func interleaveBlocks(data []byte, spec versionSpec) []byte {
	type block struct {
		data []byte
		ec   []byte
	}
	totalBlocks := spec.g1Blocks + spec.g2Blocks
	blocks := make([]block, 0, totalBlocks)
	offset := 0
	maxDataLen := 0
	for i := 0; i < spec.g1Blocks; i++ {
		d := data[offset : offset+spec.g1Data]
		offset += spec.g1Data
		if len(d) > maxDataLen {
			maxDataLen = len(d)
		}
		blocks = append(blocks, block{data: d, ec: rsRemainder(d, spec.ecPerBlock)})
	}
	for i := 0; i < spec.g2Blocks; i++ {
		d := data[offset : offset+spec.g2Data]
		offset += spec.g2Data
		if len(d) > maxDataLen {
			maxDataLen = len(d)
		}
		blocks = append(blocks, block{data: d, ec: rsRemainder(d, spec.ecPerBlock)})
	}

	out := make([]byte, 0, spec.dataCodewords+totalBlocks*spec.ecPerBlock)
	for i := 0; i < maxDataLen; i++ {
		for _, b := range blocks {
			if i < len(b.data) {
				out = append(out, b.data[i])
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for _, b := range blocks {
			out = append(out, b.ec[i])
		}
	}
	return out
}

func formatBits(mask int) int {
	// EC Level M = 0b00
	data := mask & 0b111
	rem := data << 10
	const gen = 0x537
	for bit := 14; bit >= 10; bit-- {
		if (rem & (1 << bit)) != 0 {
			rem ^= gen << (bit - 10)
		}
	}
	return ((data << 10) | rem) ^ 0x5412
}

func versionBits(version int) int {
	rem := version << 12
	const gen = 0x1f25
	for bit := 17; bit >= 12; bit-- {
		if (rem & (1 << bit)) != 0 {
			rem ^= gen << (bit - 12)
		}
	}
	return (version << 12) | rem
}

func buildBaseMatrix(spec versionSpec) (dark [][]bool, reserved [][]bool) {
	n := spec.size
	dark = make([][]bool, n)
	reserved = make([][]bool, n)
	for i := 0; i < n; i++ {
		dark[i] = make([]bool, n)
		reserved[i] = make([]bool, n)
	}
	setFunc := func(r, c int, val bool) {
		if r >= 0 && r < n && c >= 0 && c < n {
			dark[r][c] = val
			reserved[r][c] = true
		}
	}
	drawFinder := func(r0, c0 int) {
		for dr := -1; dr <= 7; dr++ {
			for dc := -1; dc <= 7; dc++ {
				r, c := r0+dr, c0+dc
				if r < 0 || r >= n || c < 0 || c >= n {
					continue
				}
				on := false
				if dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 {
					on = dr == 0 || dr == 6 || dc == 0 || dc == 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
				}
				setFunc(r, c, on)
			}
		}
	}
	drawFinder(0, 0)
	drawFinder(0, n-7)
	drawFinder(n-7, 0)

	// Timing patterns
	for i := 8; i < n-8; i++ {
		val := i%2 == 0
		if !reserved[6][i] {
			setFunc(6, i, val)
		}
		if !reserved[i][6] {
			setFunc(i, 6, val)
		}
	}

	// Alignment patterns
	for _, r0 := range spec.alignCenters {
		for _, c0 := range spec.alignCenters {
			if reserved[r0][c0] {
				continue
			}
			for dr := -2; dr <= 2; dr++ {
				for dc := -2; dc <= 2; dc++ {
					on := dr == -2 || dr == 2 || dc == -2 || dc == 2 || (dr == 0 && dc == 0)
					setFunc(r0+dr, c0+dc, on)
				}
			}
		}
	}

	// Dark module + reserve format info areas
	setFunc(n-8, 8, true)
	for i := 0; i < 9; i++ {
		if i != 6 {
			reserved[8][i] = true
			reserved[i][8] = true
		}
	}
	for i := 0; i < 8; i++ {
		reserved[8][n-1-i] = true
		if i < 7 {
			reserved[n-1-i][8] = true
		}
	}

	// Version info for >= 7
	if spec.version >= 7 {
		vb := versionBits(spec.version)
		for i := 0; i < 18; i++ {
			bit := ((vb >> i) & 1) == 1
			r := i / 3
			c := n - 11 + (i % 3)
			setFunc(r, c, bit)
			setFunc(c, r, bit)
		}
	}
	return dark, reserved
}

func placeDataBits(dark, reserved [][]bool, codewords []byte) {
	n := len(dark)
	bitIdx := 0
	totalBits := len(codewords) * 8
	upward := true
	for col := n - 1; col > 0; col -= 2 {
		if col == 6 {
			col--
		}
		for i := 0; i < n; i++ {
			row := i
			if upward {
				row = n - 1 - i
			}
			for dx := 0; dx < 2; dx++ {
				c := col - dx
				if reserved[row][c] {
					continue
				}
				val := false
				if bitIdx < totalBits {
					val = ((codewords[bitIdx/8] >> uint(7-(bitIdx%8))) & 1) == 1
					bitIdx++
				}
				dark[row][c] = val
			}
		}
		upward = !upward
	}
}

func applyMaskAndFormat(baseDark, reserved [][]bool, mask int) [][]bool {
	n := len(baseDark)
	m := make([][]bool, n)
	for r := 0; r < n; r++ {
		m[r] = make([]bool, n)
		copy(m[r], baseDark[r])
		for c := 0; c < n; c++ {
			if reserved[r][c] {
				continue
			}
			var invert bool
			switch mask {
			case 0:
				invert = (r+c)%2 == 0
			case 1:
				invert = r%2 == 0
			case 2:
				invert = c%3 == 0
			case 3:
				invert = (r+c)%3 == 0
			case 4:
				invert = (r/2+c/3)%2 == 0
			case 5:
				invert = (r*c)%2+(r*c)%3 == 0
			case 6:
				invert = ((r*c)%2+(r*c)%3)%2 == 0
			case 7:
				invert = ((r+c)%2+(r*c)%3)%2 == 0
			}
			if invert {
				m[r][c] = !m[r][c]
			}
		}
	}
	fb := formatBits(mask)
	for i := 0; i < 15; i++ {
		bit := ((fb >> i) & 1) == 1
		// Vertical / left
		if i < 6 {
			m[i][8] = bit
		} else if i < 8 {
			m[i+1][8] = bit
		} else {
			m[n-15+i][8] = bit
		}
		// Horizontal / top
		if i < 8 {
			m[8][n-1-i] = bit
		} else if i < 9 {
			m[8][7] = bit
		} else {
			m[8][14-i] = bit
		}
	}
	return m
}

func penaltyScore(m [][]bool) int {
	n := len(m)
	score := 0
	// Rule 1: 5+ consecutive same color in row/col
	for r := 0; r < n; r++ {
		runColor := m[r][0]
		runLen := 1
		for c := 1; c < n; c++ {
			if m[r][c] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += 3 + (runLen - 5)
				}
				runColor = m[r][c]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += 3 + (runLen - 5)
		}
	}
	for c := 0; c < n; c++ {
		runColor := m[0][c]
		runLen := 1
		for r := 1; r < n; r++ {
			if m[r][c] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += 3 + (runLen - 5)
				}
				runColor = m[r][c]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += 3 + (runLen - 5)
		}
	}
	// Rule 2: 2x2 blocks
	for r := 0; r < n-1; r++ {
		for c := 0; c < n-1; c++ {
			v := m[r][c]
			if m[r][c+1] == v && m[r+1][c] == v && m[r+1][c+1] == v {
				score += 3
			}
		}
	}
	// Rule 3: 1:1:3:1:1 finder-like pattern with 4 light modules
	matchFinder := func(vals []bool) bool {
		if len(vals) != 11 {
			return false
		}
		p1 := []bool{false, false, false, false, true, false, true, true, true, false, true}
		p2 := []bool{true, false, true, true, true, false, true, false, false, false, false}
		ok1, ok2 := true, true
		for i := 0; i < 11; i++ {
			if vals[i] != p1[i] {
				ok1 = false
			}
			if vals[i] != p2[i] {
				ok2 = false
			}
		}
		return ok1 || ok2
	}
	buf := make([]bool, 11)
	for r := 0; r < n; r++ {
		for c := 0; c <= n-11; c++ {
			copy(buf, m[r][c:c+11])
			if matchFinder(buf) {
				score += 40
			}
		}
	}
	for c := 0; c < n; c++ {
		for r := 0; r <= n-11; r++ {
			for k := 0; k < 11; k++ {
				buf[k] = m[r+k][c]
			}
			if matchFinder(buf) {
				score += 40
			}
		}
	}
	// Rule 4: dark ratio
	darkCount := 0
	for r := 0; r < n; r++ {
		for c := 0; c < n; c++ {
			if m[r][c] {
				darkCount++
			}
		}
	}
	percent := (darkCount * 100) / (n * n)
	prev5 := (percent / 5) * 5
	next5 := prev5 + 5
	d1 := prev5 - 50
	if d1 < 0 {
		d1 = -d1
	}
	d2 := next5 - 50
	if d2 < 0 {
		d2 = -d2
	}
	if d2 < d1 {
		d1 = d2
	}
	score += (d1 / 5) * 10
	return score
}

func Encode(text string) (*Matrix, error) {
	payload := []byte(text)
	if len(payload) == 0 {
		return nil, errors.New("QR payload cannot be empty")
	}
	spec, err := selectVersion(len(payload))
	if err != nil {
		return nil, err
	}
	data := encodeDataCodewords(payload, spec)
	stream := interleaveBlocks(data, spec)
	dark, reserved := buildBaseMatrix(spec)
	placeDataBits(dark, reserved, stream)

	bestMask := 0
	bestScore := -1
	var bestMatrix [][]bool
	for mask := 0; mask < 8; mask++ {
		candidate := applyMaskAndFormat(dark, reserved, mask)
		sc := penaltyScore(candidate)
		if bestScore < 0 || sc < bestScore {
			bestScore = sc
			bestMask = mask
			bestMatrix = candidate
		}
	}
	_ = bestMask
	return &Matrix{
		Version: spec.version,
		Size:    spec.size,
		Modules: bestMatrix,
	}, nil
}

// RenderTerminal renders the QR code with white quiet zone using Unicode half blocks
// so every dark module renders cleanly on dark or light SSH terminals.
func RenderTerminal(text string, asciiOnly bool) (string, error) {
	m, err := Encode(text)
	if err != nil {
		return "", err
	}
	const quiet = 2
	total := m.Size + quiet*2
	isDark := func(r, c int) bool {
		mr, mc := r-quiet, c-quiet
		if mr < 0 || mr >= m.Size || mc < 0 || mc >= m.Size {
			return false
		}
		return m.Modules[mr][mc]
	}

	var b strings.Builder
	if asciiOnly {
		for r := 0; r < total; r++ {
			for c := 0; c < total; c++ {
				if isDark(r, c) {
					b.WriteString("  ")
				} else {
					b.WriteString("##")
				}
			}
			b.WriteByte('\n')
		}
		return b.String(), nil
	}

	// Render inverted on dark-friendly white background: light module = filled white, dark module = space,
	// or explicit ANSI white background / black foreground for guaranteed scanner readability.
	const reset = "\x1b[0m"
	const bw = "\x1b[30;47m"
	for r := 0; r < total; r += 2 {
		b.WriteString(bw)
		for c := 0; c < total; c++ {
			top := isDark(r, c)
			bot := false
			if r+1 < total {
				bot = isDark(r+1, c)
			}
			switch {
			case top && bot:
				b.WriteRune('█')
			case top && !bot:
				b.WriteRune('▀')
			case !top && bot:
				b.WriteRune('▄')
			default:
				b.WriteRune(' ')
			}
		}
		b.WriteString(reset)
		b.WriteByte('\n')
	}
	return b.String(), nil
}
