package doc

import "testing"

// Monaco's ranges, applied to a Go string. Every case here is a shape the
// editor really produces: the columns are UTF-16 code units and 1-based, the
// end is exclusive, and a `file:change` may carry several ranges that are all
// expressed against the document as it was BEFORE any of them ran.
func TestApplyEdits(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		content string
		edits   []Edit
		want    string
	}{
		{
			name:    "a single character, which is what a keystroke is",
			content: "const x = 1;\n",
			edits:   []Edit{{Start: Position{1, 7}, End: Position{1, 7}, Text: "y"}},
			want:    "const yx = 1;\n",
		},
		{
			name:    "into an empty document",
			content: "",
			edits:   []Edit{{Start: Position{1, 1}, End: Position{1, 1}, Text: "hello"}},
			want:    "hello",
		},
		{
			name:    "a newline, which inserts a line",
			content: "line1\nline2\n",
			edits:   []Edit{{Start: Position{1, 6}, End: Position{1, 6}, Text: "\nmid"}},
			want:    "line1\nmid\nline2\n",
		},
		{
			name:    "a paste of several lines",
			content: "a\nb\n",
			edits:   []Edit{{Start: Position{2, 1}, End: Position{2, 1}, Text: "one\ntwo\n"}},
			want:    "a\none\ntwo\nb\n",
		},
		{
			name:    "a delete inside one line",
			content: "abcdef\n",
			edits:   []Edit{{Start: Position{1, 2}, End: Position{1, 5}, Text: ""}},
			want:    "aef\n",
		},
		{
			name:    "a delete spanning three lines",
			content: "one\ntwo\nthree\n",
			edits:   []Edit{{Start: Position{1, 2}, End: Position{3, 3}, Text: ""}},
			want:    "oree\n",
		},
		{
			name:    "a replace spanning lines",
			content: "one\ntwo\nthree\n",
			edits:   []Edit{{Start: Position{1, 2}, End: Position{3, 3}, Text: "Z"}},
			want:    "oZree\n",
		},
		{
			// Backspace at the start of a line: the range ends at column 1 of the
			// NEXT line, and the whole terminator has to go with it.
			name:    "joining two lines",
			content: "one\ntwo\n",
			edits:   []Edit{{Start: Position{1, 4}, End: Position{2, 1}, Text: ""}},
			want:    "onetwo\n",
		},
		{
			// A CRLF file. Monaco reports the last column of "one" as 4, not 5:
			// the terminator is not part of the line, so an insert at the end of
			// the line must land BEFORE the carriage return.
			name:    "at the end of a CRLF line",
			content: "one\r\ntwo\r\n",
			edits:   []Edit{{Start: Position{1, 4}, End: Position{1, 4}, Text: "X"}},
			want:    "oneX\r\ntwo\r\n",
		},
		{
			name:    "joining two CRLF lines takes both bytes",
			content: "one\r\ntwo\r\n",
			edits:   []Edit{{Start: Position{1, 4}, End: Position{2, 1}, Text: ""}},
			want:    "onetwo\r\n",
		},
		{
			// `é` is one column and two bytes. Reading the column as a byte
			// offset would put the insert inside it.
			name:    "a column after a two-byte rune",
			content: "café\n",
			edits:   []Edit{{Start: Position{1, 5}, End: Position{1, 5}, Text: "!"}},
			want:    "café!\n",
		},
		{
			// `😀` is ONE rune and TWO UTF-16 code units, so `b` is at column 4.
			// Counting runes instead of code units puts this insert one place
			// early, which is the bug this case exists to catch.
			name:    "a column after an emoji",
			content: "a😀b",
			edits:   []Edit{{Start: Position{1, 4}, End: Position{1, 4}, Text: "X"}},
			want:    "a😀Xb",
		},
		{
			name:    "a column before an emoji",
			content: "a😀b",
			edits:   []Edit{{Start: Position{1, 2}, End: Position{1, 2}, Text: "X"}},
			want:    "aX😀b",
		},
		{
			// Not a position Monaco can produce: the pair is atomic in its
			// buffer. Rounding FORWARD is what keeps the result valid UTF-8.
			name:    "a column inside a surrogate pair rounds forward",
			content: "a😀b",
			edits:   []Edit{{Start: Position{1, 3}, End: Position{1, 3}, Text: "X"}},
			want:    "a😀Xb",
		},
		{
			name:    "deleting an emoji takes the whole rune",
			content: "a😀b",
			edits:   []Edit{{Start: Position{1, 2}, End: Position{1, 4}, Text: ""}},
			want:    "ab",
		},
		{
			// Two carets, one frame. Both ranges name the ORIGINAL document, so
			// applying them front to back would put the second insert one byte
			// late.
			name:    "two edits arriving last-first, as Monaco sends them",
			content: "abc\ndef\n",
			edits: []Edit{
				{Start: Position{2, 2}, End: Position{2, 2}, Text: "Y"},
				{Start: Position{1, 2}, End: Position{1, 2}, Text: "X"},
			},
			want: "aXbc\ndYef\n",
		},
		{
			name:    "the same two edits arriving first-last",
			content: "abc\ndef\n",
			edits: []Edit{
				{Start: Position{1, 2}, End: Position{1, 2}, Text: "X"},
				{Start: Position{2, 2}, End: Position{2, 2}, Text: "Y"},
			},
			want: "aXbc\ndYef\n",
		},
		{
			name:    "a line past the end of the document clamps to the end",
			content: "abc",
			edits:   []Edit{{Start: Position{9, 9}, End: Position{9, 9}, Text: "X"}},
			want:    "abcX",
		},
		{
			name:    "a column past the end of a line clamps to the line",
			content: "abc\ndef\n",
			edits:   []Edit{{Start: Position{1, 99}, End: Position{1, 99}, Text: "X"}},
			want:    "abcX\ndef\n",
		},
		{
			name:    "an inverted range is normalised, not dropped",
			content: "abcdef",
			edits:   []Edit{{Start: Position{1, 5}, End: Position{1, 2}, Text: ""}},
			want:    "aef",
		},
		{
			name:    "no edits is not a change",
			content: "abc",
			edits:   nil,
			want:    "abc",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := ApplyEdits(tc.content, tc.edits); got != tc.want {
				t.Fatalf("ApplyEdits(%q) = %q, want %q", tc.content, got, tc.want)
			}
		})
	}
}

// The caller's slice is not reordered underneath it. ApplyEdits sorts, and the
// same slice is echoed to the room as `file:changed.edits` — a sort in place
// would fan out a different array from the one the client sent.
func TestApplyEditsDoesNotReorderTheCallersSlice(t *testing.T) {
	t.Parallel()
	edits := []Edit{
		{Start: Position{1, 2}, End: Position{1, 2}, Text: "X"},
		{Start: Position{2, 2}, End: Position{2, 2}, Text: "Y"},
	}
	ApplyEdits("abc\ndef\n", edits)
	if edits[0].Text != "X" || edits[1].Text != "Y" {
		t.Fatalf("the caller's slice was reordered: %+v", edits)
	}
}
