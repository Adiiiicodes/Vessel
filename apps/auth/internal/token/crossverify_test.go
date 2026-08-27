package token_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"vessel/apps/auth/internal/token"
)

// CROSS-LANGUAGE VERIFICATION.
//
// This is the single most important test in the package, and it is the one that
// cannot be written as an assertion about the claim set. The TypeScript API does
// not call this service to validate a token — `plugins/auth.ts` verifies the
// signature itself, with `jsonwebtoken`, on every authenticated request. So the
// question "will the TS API accept what Go signs" is only answered by asking the
// TS API.
//
// Both directions are checked. Go→TS is the one that matters in production; the
// reverse proves the two implementations agree rather than merely overlapping,
// and catches the case where Go is lenient about something TS emits.
//
// It shells out to node with NODE_PATH pointed at the API's own node_modules, so
// the library doing the verifying is the exact one production uses — not a
// re-implementation of it and not a different version.

func apiNodeModules(t *testing.T) string {
	t.Helper()
	// internal/token → apps/auth → apps → apps/api/node_modules
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "api", "node_modules"))
	if err != nil {
		t.Fatalf("resolving node_modules: %v", err)
	}
	return p
}

func requireNodeWithJWT(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not on PATH — cross-language verification skipped")
	}
	nm := apiNodeModules(t)
	if _, err := os.Stat(filepath.Join(nm, "jsonwebtoken")); err != nil {
		t.Skipf("jsonwebtoken not found under %s — run pnpm install in apps/api", nm)
	}
	return nm
}

func runNode(t *testing.T, nodeModules, script string, env ...string) (string, error) {
	t.Helper()
	f := filepath.Join(t.TempDir(), "script.cjs")
	if err := os.WriteFile(f, []byte(script), 0o600); err != nil {
		t.Fatalf("writing script: %v", err)
	}
	cmd := exec.Command("node", f)
	cmd.Env = append(os.Environ(), "NODE_PATH="+nodeModules)
	cmd.Env = append(cmd.Env, env...)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// The verification options are copied from `apps/api/src/services/auth/utils/jwt.util.ts`:
// the algorithm list is pinned and the issuer is checked, exactly as production does.
const verifyScript = `
const jwt = require('jsonwebtoken');
const payload = jwt.verify(process.env.TOKEN, process.env.PUBLIC_KEY, {
  algorithms: ['RS256'],
  issuer: process.env.ISSUER,
});
process.stdout.write(JSON.stringify(payload));
`

func TestGoSignedTokenVerifiesInTypeScript(t *testing.T) {
	nm := requireNodeWithJWT(t)
	priv, pub, _ := keys(t)

	s, err := token.New(token.Config{
		PrivateKeyPEM: priv, PublicKeyPEM: pub, Issuer: issuer,
		AccessTTL: time.Hour, RefreshTTL: 168 * time.Hour,
	})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}

	now := time.Now()
	tokenStr, jti, err := s.SignAccess("user-cross-1", now)
	if err != nil {
		t.Fatalf("SignAccess: %v", err)
	}

	out, err := runNode(t, nm, verifyScript,
		"TOKEN="+tokenStr, "PUBLIC_KEY="+pub, "ISSUER="+issuer)
	if err != nil {
		t.Fatalf("the TypeScript verifier REJECTED a Go-signed token: %v\n%s", err, out)
	}

	var claims map[string]any
	if err := json.Unmarshal([]byte(out), &claims); err != nil {
		t.Fatalf("decoding node output %q: %v", out, err)
	}

	// The claim set `plugins/auth.ts` actually reads: sub becomes request.userId,
	// jti feeds the blocklist lookup, iat feeds the epoch comparison.
	if claims["sub"] != "user-cross-1" {
		t.Errorf("sub = %v", claims["sub"])
	}
	if claims["jti"] != jti {
		t.Errorf("jti = %v, want %q", claims["jti"], jti)
	}
	if claims["type"] != "access" {
		t.Errorf("type = %v — the TS verifier rejects anything but 'access' here", claims["type"])
	}
	if claims["iss"] != issuer {
		t.Errorf("iss = %v", claims["iss"])
	}
	if iat, ok := claims["iat"].(float64); !ok || int64(iat) != now.Unix() {
		t.Errorf("iat = %v, want %d — the epoch check compares against this", claims["iat"], now.Unix())
	}
}

func TestGoSignedRefreshTokenVerifiesInTypeScript(t *testing.T) {
	nm := requireNodeWithJWT(t)
	priv, pub, _ := keys(t)
	s, err := token.New(token.Config{
		PrivateKeyPEM: priv, PublicKeyPEM: pub, Issuer: issuer,
		AccessTTL: time.Hour, RefreshTTL: 168 * time.Hour,
	})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}

	const sessionID = "22222222-2222-4222-8222-222222222222"
	tokenStr, err := s.SignRefresh("user-cross-2", sessionID, time.Now())
	if err != nil {
		t.Fatalf("SignRefresh: %v", err)
	}

	out, err := runNode(t, nm, verifyScript, "TOKEN="+tokenStr, "PUBLIC_KEY="+pub, "ISSUER="+issuer)
	if err != nil {
		t.Fatalf("the TypeScript verifier REJECTED a Go-signed refresh token: %v\n%s", err, out)
	}
	var claims map[string]any
	if err := json.Unmarshal([]byte(out), &claims); err != nil {
		t.Fatalf("decoding %q: %v", out, err)
	}
	if claims["jti"] != sessionID {
		t.Errorf("jti = %v, want the session id %q", claims["jti"], sessionID)
	}
	if claims["type"] != "refresh" {
		t.Errorf("type = %v", claims["type"])
	}
}

// The signing side of jwt.util.ts, so the reverse direction uses the shape
// production actually emits — including `expiresIn` in seconds and the same
// issuer option.
const signScript = `
const jwt = require('jsonwebtoken');
const t = jwt.sign(
  { sub: process.env.SUB, jti: process.env.JTI, type: process.env.TYPE },
  process.env.PRIVATE_KEY,
  { algorithm: 'RS256', expiresIn: 3600, issuer: process.env.ISSUER },
);
process.stdout.write(t);
`

func TestTypeScriptSignedTokenVerifiesInGo(t *testing.T) {
	nm := requireNodeWithJWT(t)
	priv, pub, _ := keys(t)
	s, err := token.New(token.Config{
		PrivateKeyPEM: priv, PublicKeyPEM: pub, Issuer: issuer,
		AccessTTL: time.Hour, RefreshTTL: 168 * time.Hour,
	})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}

	out, err := runNode(t, nm, signScript,
		"PRIVATE_KEY="+priv, "ISSUER="+issuer,
		"SUB=user-cross-3", "JTI=jti-from-ts", "TYPE=access")
	if err != nil {
		t.Fatalf("node failed to sign: %v\n%s", err, out)
	}

	c, err := s.Verify(out, token.TypeAccess)
	if err != nil {
		t.Fatalf("Go REJECTED a TypeScript-signed token: %v", err)
	}
	if c.Subject != "user-cross-3" || c.ID != "jti-from-ts" {
		t.Errorf("claims = %+v", c)
	}
}

// Agreement on rejection matters as much as agreement on acceptance: an
// implementation that accepts what the other refuses is a hole, not a nicety.
func TestBothImplementationsRejectAWrongIssuer(t *testing.T) {
	nm := requireNodeWithJWT(t)
	priv, pub, _ := keys(t)
	s, err := token.New(token.Config{
		PrivateKeyPEM: priv, PublicKeyPEM: pub, Issuer: issuer,
		AccessTTL: time.Hour, RefreshTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("token.New: %v", err)
	}

	signed, err := runNode(t, nm, signScript,
		"PRIVATE_KEY="+priv, "ISSUER=some-other-issuer",
		"SUB=u", "JTI=j", "TYPE=access")
	if err != nil {
		t.Fatalf("node sign: %v\n%s", err, signed)
	}
	if _, err := s.Verify(signed, token.TypeAccess); err == nil {
		t.Error("Go accepted a token whose issuer the TS verifier would reject")
	}
	if out, err := runNode(t, nm, verifyScript,
		"TOKEN="+signed, "PUBLIC_KEY="+pub, "ISSUER="+issuer); err == nil {
		t.Errorf("the TS verifier accepted a wrong-issuer token: %s", out)
	}
}
