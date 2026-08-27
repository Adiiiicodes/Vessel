package fs

import "testing"

// The encoding field is the difference between saving a PNG and saving a
// description of one: a client that sends base64 and a server that writes the
// base64 TEXT produces a file that opens in no image viewer and is exactly the
// right size to look plausible.
func TestDecodeBody(t *testing.T) {
	t.Parallel()
	if b, err := decodeBody("hello", ""); err != nil || string(b) != "hello" {
		t.Errorf("utf8 default: %q %v", b, err)
	}
	if b, err := decodeBody("aGVsbG8=", "base64"); err != nil || string(b) != "hello" {
		t.Errorf("base64: %q %v", b, err)
	}
	if _, err := decodeBody("not base64!!", "base64"); err == nil {
		t.Error("invalid base64 was accepted, and would have been written verbatim")
	}
	if _, err := decodeBody("x", "rot13"); err == nil {
		t.Error("an unknown encoding was accepted")
	}
}
