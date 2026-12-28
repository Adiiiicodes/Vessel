package pty

import (
	"os"
	"os/exec"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// The fallback terminal inherits the container's env, which holds the provider
// key and the agent's password. This runs the real wrapper script under a real
// bash with those set and asks the resulting shell for its environment.
func TestTheFallbackShellDoesNotInheritTheContainersSecrets(t *testing.T) {
	if _, err := os.Stat("/bin/bash"); err != nil {
		t.Skip("no /bin/bash on this machine")
	}
	cmd := exec.Command("/bin/bash", "-c", execScript, "vessel-terminal", "vessel-term-test", "/bin/bash")
	cmd.Env = []string{
		"PATH=/usr/bin:/bin", "HOME=/tmp",
		"OPENROUTER_API_KEY=leak-canary-1", "ASTRA_SERVER_PASSWORD=leak-canary-2", "EXA_API_KEY=leak-canary-3",
	}
	cmd.Stdin = strings.NewReader("env; echo \"argv0=$0\"\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("wrapper script failed: %v", err)
	}
	got := string(out)
	if strings.Contains(got, "leak-canary") {
		t.Fatalf("the fallback shell still sees a secret:\n%s", got)
	}
	// The scrub must not cost the shell what it needs, or the marker killRemote
	// finds it by.
	for _, want := range []string{"PATH=", "HOME=/tmp", "argv0=vessel-term-test"} {
		if !strings.Contains(got, want) {
			t.Errorf("want %q in the shell's output, got:\n%s", want, got)
		}
	}
}

// One list per language. The API's is the reference (its own test ties it to
// what the launcher injects); a name added there and not here is a secret the
// fallback terminal prints.
func TestScrubbedEnvNamesMatchTheAPIList(t *testing.T) {
	src, err := os.ReadFile("../../../api/src/services/sandbox/exec-env.ts")
	if err != nil {
		t.Skipf("the API source is not next to this checkout: %v", err)
	}
	block := regexp.MustCompile(`(?s)EXEC_SCRUBBED_ENV_NAMES[^=]*=\s*\[(.*?)\];`).FindSubmatch(src)
	if block == nil {
		t.Fatal("EXEC_SCRUBBED_ENV_NAMES not found in exec-env.ts; this test needs updating with it")
	}
	var want []string
	for _, m := range regexp.MustCompile(`(?m)^\s*'([A-Z0-9_]+)',`).FindAllSubmatch(block[1], -1) {
		want = append(want, string(m[1]))
	}
	if !reflect.DeepEqual(scrubbedEnvNames, want) {
		t.Fatalf("scrubbedEnvNames differs from EXEC_SCRUBBED_ENV_NAMES\n go: %v\napi: %v", scrubbedEnvNames, want)
	}
}
