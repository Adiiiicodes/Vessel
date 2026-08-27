package fs

import (
	"strings"
	"testing"
)

// The exclusion list is the difference between a tree listing that costs a
// couple of dozen requests and one that costs forty thousand. It is also the
// difference between the socket showing node_modules and the REST file API
// hiding it, which a user reports as a bug in whichever one they saw last.
func TestExclusionsMatchTheAPIsList(t *testing.T) {
	t.Parallel()
	for _, name := range []string{
		"node_modules", ".git", ".next", ".next-verify", "dist", "build",
		".cache", ".turbo", ".pnpm-store", ".venv", "vendor", "coverage",
		".yarn", ".expo", ".opencode", "__astra_dehydrate_snap__", ".figma",
		"AGENTS.md", ".vessel-template", ".vessel-layout.json", ".dev.log",
		"tsconfig.tsbuildinfo",
		// The one wildcard entry in the API's list, `*/.dev-server.*`.
		".dev-server.cmd", ".dev-server.sup.lock", ".dev-server.pid",
	} {
		if !IsExcluded(name) {
			t.Errorf("%q is not excluded but the API's FIND_EXCLUSIONS hides it", name)
		}
	}
	for _, name := range []string{
		"app", "components", "lib", "package.json", "next.config.mjs",
		"README.md", "src", "public", ".gitignore", ".env.local",
		// Near-misses that must NOT be swept up: a user's own file called
		// `distance.ts` is not `dist`.
		"distance.ts", "buildings", "vendors.ts", "node_modules.md",
	} {
		if IsExcluded(name) {
			t.Errorf("%q is excluded but it is the user's own file", name)
		}
	}
}

// find(1) emits depth-first and the two passes are separate, so the order out of
// the container is not the order the tree needs. assemble must not promote an
// orphan to the root: that is how a listing ends up showing `node_modules/foo`
// as a top-level folder after its parent was excluded.
func TestAssembleNestsAndDropsOrphans(t *testing.T) {
	t.Parallel()
	flat := []*Node{
		{Path: "app", Name: "app", Type: "directory"},
		{Path: "package.json", Name: "package.json", Type: "file"},
		{Path: "app/page.tsx", Name: "page.tsx", Type: "file"},
		{Path: "app/api", Name: "api", Type: "directory"},
		{Path: "app/api/route.ts", Name: "route.ts", Type: "file"},
		// Parent was excluded, so this must vanish rather than float up.
		{Path: "node_modules/react/index.js", Name: "index.js", Type: "file"},
	}
	byPath := map[string]*Node{}
	for _, n := range flat {
		byPath[n.Path] = n
	}

	roots := assemble("", flat, byPath)
	if len(roots) != 2 {
		t.Fatalf("roots = %d, want 2 (app, package.json): %+v", len(roots), roots)
	}
	// Directories first, then names.
	if roots[0].Name != "app" || roots[1].Name != "package.json" {
		t.Fatalf("root order = %q, %q; want directories first", roots[0].Name, roots[1].Name)
	}
	app := roots[0]
	if len(app.Children) != 2 {
		t.Fatalf("app has %d children, want 2", len(app.Children))
	}
	if app.Children[0].Name != "api" || app.Children[1].Name != "page.tsx" {
		t.Fatalf("app children = %q, %q; want api, page.tsx", app.Children[0].Name, app.Children[1].Name)
	}
	if len(app.Children[0].Children) != 1 {
		t.Fatalf("app/api has %d children, want 1", len(app.Children[0].Children))
	}
	for _, r := range roots {
		if strings.HasPrefix(r.Path, "node_modules") {
			t.Fatalf("an orphan under an excluded parent was promoted to the root: %q", r.Path)
		}
	}
}

// A subtree listing roots at the requested path, not at the workspace root.
func TestAssembleRootsAtTheRequestedSubtree(t *testing.T) {
	t.Parallel()
	flat := []*Node{
		{Path: "app/page.tsx", Name: "page.tsx", Type: "file"},
		{Path: "app/api", Name: "api", Type: "directory"},
		{Path: "app/api/route.ts", Name: "route.ts", Type: "file"},
	}
	byPath := map[string]*Node{}
	for _, n := range flat {
		byPath[n.Path] = n
	}
	roots := assemble("app", flat, byPath)
	if len(roots) != 2 {
		t.Fatalf("roots = %d, want 2: %+v", len(roots), roots)
	}
}

// -prune, not -not -path: the excluded subtree must cost one test rather than
// one per file. The distinction is invisible in the output and is the reason the
// scan finishes inside its timeout on a real project.
func TestFindScriptPrunesAndTerminatesWithItsMarker(t *testing.T) {
	t.Parallel()
	script := findScript(12)
	if !strings.Contains(script, "-prune -o") {
		t.Error("the scan does not prune; it will walk node_modules")
	}
	if strings.Contains(script, "-not -path") {
		t.Error("the scan uses -not -path, which still descends into every excluded tree")
	}
	if !strings.Contains(script, "-name 'node_modules'") {
		t.Error("node_modules is not in the prune expression")
	}
	if !strings.Contains(script, "-name '.dev-server.*'") {
		t.Error("the .dev-server.* prefix is not in the prune expression")
	}
	if !strings.HasSuffix(strings.TrimSpace(script), "echo '"+scanDoneMarker+"'") {
		t.Errorf("the scan does not end with its completion marker, so a killed scan reads as a complete one:\n%s", script)
	}
	// Files first: whichever pass runs second is the one the entry cap discards.
	f, d := strings.Index(script, "-type f -print"), strings.Index(script, "-type d -print")
	if f < 0 || d < 0 || f > d {
		t.Error("the directory pass runs before the file pass; the cap would discard the user's code")
	}
	// The path arrives as $1, never interpolated into the script text.
	if !strings.Contains(script, `find "$1"`) {
		t.Error("the scan interpolates a path into the script instead of passing it as $1")
	}
}

func TestMimeAndImageDetection(t *testing.T) {
	t.Parallel()
	if !isImagePath("public/logo.PNG") {
		t.Error("image detection is case-sensitive")
	}
	if isImagePath("app/page.tsx") {
		t.Error("a .tsx is not an image")
	}
	if got := mimeOf("a/b.ts", false); got != "text/typescript" {
		t.Errorf("mimeOf(.ts) = %q", got)
	}
	if got := mimeOf("a/b.unknown", true); got != "application/octet-stream" {
		t.Errorf("mimeOf(unknown, binary) = %q", got)
	}
	if got := mimeOf("a/b.unknown", false); got != "text/plain" {
		t.Errorf("mimeOf(unknown, text) = %q", got)
	}
}
