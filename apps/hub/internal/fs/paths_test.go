package fs

import (
	"strings"
	"testing"
)

// The security property, stated as a table. Every entry here is a path that must
// never reach the container, and the reason it is refused is asserted too —
// because "refused" with the wrong reason is a rule that happens to catch this
// input and will not catch the next one.
func TestCleanPathRefusesEverythingThatEscapes(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want PathErrorReason
	}{
		// Absolute. Refused, never re-rooted: silently turning /etc/passwd into
		// /app/etc/passwd would let a client believe it read what it asked for.
		{"/etc/passwd", ReasonAbsolute},
		{"/app/package.json", ReasonAbsolute},
		{"//etc/passwd", ReasonAbsolute},

		// Traversal, in the spellings that actually get tried.
		{"../../etc/passwd", ReasonTraversal},
		{"..", ReasonTraversal},
		{"../", ReasonTraversal},
		{"app/../../etc/passwd", ReasonTraversal},
		{"a/b/../../../etc/passwd", ReasonTraversal},
		{"./../../etc/passwd", ReasonTraversal},
		// The one a post-normalisation check alone misses: path.Clean collapses
		// it to "src", so by the time you look there is nothing to see.
		{"src/foo/..", ReasonTraversal},

		// Control characters. A NUL truncates the path at the first C API that
		// touches it, so this string is one path to Go and another to the kernel.
		{"a.txt\x00/../../etc/passwd", ReasonControlChar},
		{"a\x00", ReasonControlChar},
		{"we\x1bird", ReasonControlChar},
		{"two\nlines", ReasonControlChar},
		{"tab\there", ReasonControlChar},
		{"del\x7f", ReasonControlChar},

		// Length.
		{strings.Repeat("a", 300), ReasonSegmentTooLong},
		{strings.Repeat("a/", 2100) + "b", ReasonTooLong},
	}
	for _, tc := range cases {
		rel, abs, err := CleanPath(tc.in)
		if err == nil {
			t.Errorf("CleanPath(%q) was ACCEPTED as rel=%q abs=%q", tc.in, rel, abs)
			continue
		}
		pe, ok := err.(*PathError)
		if !ok {
			t.Errorf("CleanPath(%q) returned %T, want *PathError", tc.in, err)
			continue
		}
		if pe.Reason != tc.want {
			t.Errorf("CleanPath(%q) reason = %q, want %q", tc.in, pe.Reason, tc.want)
		}
	}
}

func TestCleanPathAcceptsAndNormalisesRealPaths(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in      string
		wantRel string
		wantAbs string
	}{
		{"package.json", "package.json", "/app/package.json"},
		{"./package.json", "package.json", "/app/package.json"},
		{"app/page.tsx", "app/page.tsx", "/app/app/page.tsx"},
		{"app//page.tsx", "app/page.tsx", "/app/app/page.tsx"},
		{"a/./b/c.ts", "a/b/c.ts", "/app/a/b/c.ts"},
		{"名前.ts", "名前.ts", "/app/名前.ts"},
		{"a file with spaces.ts", "a file with spaces.ts", "/app/a file with spaces.ts"},
		{"weird';rm -rf /;.ts", "weird';rm -rf /;.ts", "/app/weird';rm -rf /;.ts"},
		// The root itself: legal for a tree listing, and CleanFilePath refuses it.
		{".", "", "/app"},
		{"", "", "/app"},
		{"./", "", "/app"},
	}
	for _, tc := range cases {
		rel, abs, err := CleanPath(tc.in)
		if err != nil {
			t.Errorf("CleanPath(%q) refused: %v", tc.in, err)
			continue
		}
		if rel != tc.wantRel || abs != tc.wantAbs {
			t.Errorf("CleanPath(%q) = (%q, %q), want (%q, %q)", tc.in, rel, abs, tc.wantRel, tc.wantAbs)
		}
	}
}

// A shell metacharacter in a filename is a FILENAME. It survives validation
// because argv is what keeps it harmless — rejecting it here would refuse legal
// files and teach the next reader that quoting is handled by the validator.
func TestShellMetacharactersAreNotAPathViolation(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"$(id).ts", "a;b.ts", "a|b.ts", "a&b.ts", "back\\slash.ts", "*.ts"} {
		if _, _, err := CleanPath(name); err != nil {
			t.Errorf("CleanPath(%q) refused a legal filename: %v", name, err)
		}
	}
}

func TestCleanFilePathRefusesTheRoot(t *testing.T) {
	t.Parallel()
	for _, in := range []string{".", "./", "", "a/.."} {
		if rel, _, err := CleanFilePath(in); err == nil {
			t.Errorf("CleanFilePath(%q) accepted the workspace root as a file (rel=%q)", in, rel)
		}
	}
}
