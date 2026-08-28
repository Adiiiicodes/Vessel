package doc

import (
	"sort"
	"strings"
)

// Position is the contract's `Position`: a 1-based line and a 1-based column,
// which is Monaco's convention and therefore the editor's.
//
// THE COLUMN IS COUNTED IN UTF-16 CODE UNITS, not in bytes and not in runes.
// That is not a detail: a JavaScript string is a UTF-16 sequence, `column` comes
// out of Monaco's own position arithmetic, and Go strings are UTF-8. `é` is two
// bytes and one column; `😀` is four bytes, one rune, and TWO columns. Reading
// `column` as a byte index puts every edit after the first non-ASCII character
// of a line in the wrong place — and the wrong place is silent, because the
// result is still a valid string.
type Position struct {
	Line   int `json:"line"`
	Column int `json:"column"`
}

// Edit is the contract's `TextEdit`: replace everything from Start (inclusive)
// to End (exclusive) with Text. An insert is Start == End; a delete is an empty
// Text.
type Edit struct {
	Start Position `json:"start"`
	End   Position `json:"end"`
	Text  string   `json:"text"`
}

// ApplyEdits replaces each edit's range with its text and returns the result.
//
// THE EDITS ARE APPLIED FROM THE END OF THE DOCUMENT BACKWARDS, and that is a
// correctness rule rather than an optimisation. Every range in one
// `file:change` is expressed against the document as it was BEFORE any of them
// ran — that is what Monaco's `IModelContentChangedEvent.changes` are, and it is
// the only interpretation under which a multi-cursor edit means anything.
// Applying them front to back would shift every later range by the length
// difference of every earlier one, so a two-caret insert would land the second
// character somewhere it was never typed. Applied last-first, no earlier range
// has moved by the time it is used, so the positions stay the ones the client
// computed.
//
// Monaco already emits `changes` in that order; this sorts anyway, because a
// hub that depends on a client's array order for correctness is a hub that
// corrupts a file the day a different client sends the same edits ascending.
//
// OUT-OF-RANGE POSITIONS ARE CLAMPED, NOT REFUSED. A line past the end of the
// document resolves to its end and a column past the end of a line resolves to
// the end of that line, which is what Monaco's own `validatePosition` does. The
// alternative — refusing the frame — turns a one-position disagreement between
// two buffers into a keystroke the user loses with no way to notice.
func ApplyEdits(content string, edits []Edit) string {
	if len(edits) == 0 {
		return content
	}

	ordered := make([]Edit, len(edits))
	copy(ordered, edits)
	sort.SliceStable(ordered, func(i, j int) bool {
		return positionAfter(ordered[i].Start, ordered[j].Start)
	})

	out := content
	for _, e := range ordered {
		start, end := e.Start, e.End
		// An inverted range is a client that swapped the two ends of a
		// selection. Monaco normalises them; a hub that trusted the order would
		// delete from the end of the range to the start of it, which resolves to
		// nothing and silently drops the edit.
		if positionAfter(start, end) {
			start, end = end, start
		}
		from := offsetAt(out, start)
		to := offsetAt(out, end)
		if to < from {
			to = from
		}
		var b strings.Builder
		b.Grow(len(out) - (to - from) + len(e.Text))
		b.WriteString(out[:from])
		b.WriteString(e.Text)
		b.WriteString(out[to:])
		out = b.String()
	}
	return out
}

// positionAfter reports whether a is strictly later in the document than b.
func positionAfter(a, b Position) bool {
	if a.Line != b.Line {
		return a.Line > b.Line
	}
	return a.Column > b.Column
}

// offsetAt turns a (line, column) into a byte offset into content.
//
// THE LINE'S CONTENT EXCLUDES ITS TERMINATOR, both `\n` and `\r\n`. Monaco
// models a CRLF file with `\r\n` as its EOL and still reports the last column of
// a line as one past the last VISIBLE character, so the maximum column on
// "abc\r\n" is 4, not 5. Clamping to the byte before the `\r` is what makes an
// insert at the end of a line land before the terminator instead of between the
// carriage return and the newline — which would produce a line ending no
// editor, including the one that sent the edit, will ever agree with again.
func offsetAt(s string, p Position) int {
	line := p.Line
	if line < 1 {
		line = 1
	}

	start := 0
	for n := 1; n < line; n++ {
		i := strings.IndexByte(s[start:], '\n')
		if i < 0 {
			// Past the last line. Clamp to the end of the document, which is the
			// position Monaco would have validated this to.
			return len(s)
		}
		start += i + 1
	}

	end := len(s)
	if i := strings.IndexByte(s[start:], '\n'); i >= 0 {
		end = start + i
	}
	if end > start && s[end-1] == '\r' {
		end--
	}

	column := p.Column
	if column < 1 {
		column = 1
	}
	return start + utf16Offset(s[start:end], column-1)
}

// utf16Offset returns the byte offset in line of the given UTF-16 code-unit
// offset, clamped to the end of the line.
//
// A column that falls INSIDE a surrogate pair — half an emoji — resolves to the
// boundary AFTER it. Monaco cannot produce such a column (it validates
// positions against its own buffer, where the pair is atomic), so this is the
// answer to a frame that is already wrong; rounding forward keeps the result
// valid UTF-8, where rounding back would let a subsequent edit splice a string
// in the middle of a rune.
func utf16Offset(line string, units int) int {
	if units <= 0 {
		return 0
	}
	n := 0
	for i, r := range line {
		if n >= units {
			return i
		}
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return len(line)
}
