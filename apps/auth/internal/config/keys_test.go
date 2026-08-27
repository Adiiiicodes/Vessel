package config

import (
	"strings"
	"testing"
)

// `infra/compose/env/api.env` holds each PEM on one line with literal
// backslash-n, because a compose `env_file` has no multi-line syntax. The
// TypeScript API un-escapes them on load; this service reads THE SAME FILE.
//
// Without this the failure is `no PEM block found` at boot, which looks like a
// bad key rather than a correctly-transcribed one.
func TestPEMKeysAreUnescapedLikeTheTypeScriptAPI(t *testing.T) {
	const oneLine = `-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBg\n-----END PRIVATE KEY-----\n`

	m := complete()
	m["JWT_PRIVATE_KEY"] = oneLine
	m["JWT_PUBLIC_KEY"] = `-----BEGIN PUBLIC KEY-----\nMIIBIjANBg\n-----END PUBLIC KEY-----\n`

	cfg, err := Load(env(m))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if strings.Contains(cfg.JWTPrivateKey, `\n`) {
		t.Errorf("private key still contains literal backslash-n:\n%q", cfg.JWTPrivateKey)
	}
	want := "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBg\n-----END PRIVATE KEY-----\n"
	if cfg.JWTPrivateKey != want {
		t.Errorf("private key =\n%q\nwant\n%q", cfg.JWTPrivateKey, want)
	}
	if !strings.Contains(cfg.JWTPublicKey, "\n") {
		t.Error("public key was not un-escaped")
	}
}

// A key given with real newlines — an operator exporting one from a shell,
// or a secret manager that supports multi-line values — must survive untouched.
func TestRealNewlinesArePreserved(t *testing.T) {
	real := "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBg\n-----END PRIVATE KEY-----\n"

	m := complete()
	m["JWT_PRIVATE_KEY"] = real

	cfg, err := Load(env(m))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	// TrimSpace: Load trims the whole value, which removes the trailing newline.
	if cfg.JWTPrivateKey != strings.TrimSpace(real) {
		t.Errorf("private key =\n%q\nwant\n%q", cfg.JWTPrivateKey, strings.TrimSpace(real))
	}
}
