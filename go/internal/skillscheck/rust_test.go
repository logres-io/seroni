package skillscheck

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const (
	// rustCratesDir is the Rust workspace's crates folder.
	rustCratesDir = repoRoot + "/rust/crates"
	// repoStatusFile is the repository's status document.
	repoStatusFile = repoRoot + "/docs/STATUS.md"
)

var (
	// rustRef matches a path rooted at a framework Rust crate, including generic turbofish
	// segments and braced import lists:
	//   seroni_core::Clock
	//   seroni_http::openapi::emit
	//   seroni_http::validate::Validator::<Body>::builder
	//   seroni_logres::{TestDelivery, deliver, deliver_to}
	rustRef = regexp.MustCompile(`\b(seroni_[a-z][a-z0-9_]*)::(\{[^}\n]+\}|[A-Za-z_][A-Za-z0-9_]*(?:::(?:<[^>\n]+>::)?(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}\n]+\}))*)`)

	// rustPubDecl matches a public Rust item declaration (excluding pub(crate), pub(super), etc.,
	// because whitespace must follow pub).
	rustPubDecl = regexp.MustCompile(`\bpub\s+(?:(?:async|const|unsafe|extern\s+"[^"]*")\s+)*(struct|enum|trait|fn|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)`)

	// rustPubUse matches a public re-export statement.
	rustPubUse = regexp.MustCompile(`\bpub\s+use\s+([^;]+);`)

	// rustMacroExport matches a crate-root exported declarative macro.
	rustMacroExport = regexp.MustCompile(`#\[macro_export\]\s*macro_rules!\s*([A-Za-z_][A-Za-z0-9_]*)`)

	// rustTraitMember matches a method, associated type, or associated constant inside a pub trait.
	rustTraitMember = regexp.MustCompile(`\b(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:fn|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)`)

	// rustIdent matches a single Rust identifier.
	rustIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// rustAPI is what the framework's Rust crates export.
type rustAPI struct {
	// crates maps a crate identifier (fw_core, fw_usecase, ...) to every exported item across
	// its source files (items, re-exports, enum variants, trait members, exported macros).
	crates map[string]map[string]bool
	// rootExports maps a crate identifier to items exported directly from its crate root
	// (src/lib.rs and #[macro_export] macros).
	rootExports map[string]map[string]bool
}

// readRustAPI walks rust/crates/fw-*/src/**/*.rs and collects every public item and re-export per
// crate (mapping hyphens to underscores: fw-core -> fw_core).
func readRustAPI(t *testing.T) rustAPI {
	t.Helper()
	api := rustAPI{
		crates:      map[string]map[string]bool{},
		rootExports: map[string]map[string]bool{},
	}
	entries, err := os.ReadDir(rustCratesDir)
	if err != nil {
		t.Fatalf("read the Rust crates folder: %v", err)
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "seroni-") {
			continue
		}
		crateName := strings.ReplaceAll(e.Name(), "-", "_")
		srcDir := filepath.Join(rustCratesDir, e.Name(), "src")
		libPath := filepath.Clean(filepath.Join(srcDir, "lib.rs"))
		all := map[string]bool{}
		root := map[string]bool{}
		api.crates[crateName] = all
		api.rootExports[crateName] = root

		err := filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".rs") {
				return nil
			}
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			isRoot := filepath.Clean(path) == libPath
			parseRustSource(string(raw), isRoot, all, root)
			return nil
		})
		if err != nil {
			t.Fatalf("walk Rust crate %s: %v", e.Name(), err)
		}
	}
	if len(api.rootExports["seroni_core"]) == 0 {
		t.Fatal("found nothing exported by the crate seroni_core: the walk did not reach the Rust code")
	}
	return api
}

// parseRustSource records the public items, pub use re-exports, pub enum variants, pub trait
// members, and #[macro_export] macros declared in one Rust source file.
func parseRustSource(src string, isRoot bool, all, root map[string]bool) {
	clean := stripRustComments(src)
	for _, idx := range rustPubDecl.FindAllStringSubmatchIndex(clean, -1) {
		kind := clean[idx[2]:idx[3]]
		name := clean[idx[4]:idx[5]]
		all[name] = true
		if isRoot {
			root[name] = true
		}
		if kind == "enum" || kind == "trait" {
			if body, ok := nextBracedBlock(clean, idx[1]); ok {
				if kind == "enum" {
					addRustEnumVariants(all, body)
				} else {
					addRustTraitMembers(all, body)
				}
			}
		}
	}
	for _, m := range rustPubUse.FindAllStringSubmatch(clean, -1) {
		addRustUseTree(all, "", m[1])
		if isRoot {
			addRustUseTree(root, "", m[1])
		}
	}
	for _, m := range rustMacroExport.FindAllStringSubmatch(clean, -1) {
		all[m[1]] = true
		root[m[1]] = true
	}
}

// stripRustComments removes Rust line comments (//...) and nested block comments (/*...*/) while
// leaving string literals (including raw strings r#"..."#) intact so // inside URLs is untouched.
func stripRustComments(src string) string {
	var b strings.Builder
	b.Grow(len(src))
	n := len(src)
	for i := 0; i < n; {
		// Raw string literal: r"...", r#"..."#, br#"..."#
		if (src[i] == 'r' || (src[i] == 'b' && i+1 < n && src[i+1] == 'r')) && (i == 0 || !isRustIdentChar(src[i-1])) {
			j := i
			if src[j] == 'b' {
				j++
			}
			j++ // skip 'r'
			hashes := 0
			for j < n && src[j] == '#' {
				hashes++
				j++
			}
			if j < n && src[j] == '"' {
				b.WriteString(src[i : j+1])
				i = j + 1
				for i < n {
					ch := src[i]
					b.WriteByte(ch)
					i++
					if ch == '"' {
						matched := 0
						for matched < hashes && i+matched < n && src[i+matched] == '#' {
							matched++
						}
						if matched == hashes {
							b.WriteString(src[i : i+hashes])
							i += hashes
							break
						}
					}
				}
				continue
			}
		}
		// Normal string literal
		if src[i] == '"' {
			b.WriteByte('"')
			i++
			for i < n {
				ch := src[i]
				b.WriteByte(ch)
				i++
				if ch == '\\' && i < n {
					b.WriteByte(src[i])
					i++
					continue
				}
				if ch == '"' {
					break
				}
			}
			continue
		}
		// Line comment
		if src[i] == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		// Block comment (nested)
		if src[i] == '/' && i+1 < n && src[i+1] == '*' {
			depth := 1
			i += 2
			for i < n && depth > 0 {
				switch {
				case src[i] == '/' && i+1 < n && src[i+1] == '*':
					depth++
					i += 2
				case src[i] == '*' && i+1 < n && src[i+1] == '/':
					depth--
					i += 2
				default:
					if src[i] == '\n' {
						b.WriteByte('\n')
					}
					i++
				}
			}
			b.WriteByte(' ')
			continue
		}
		b.WriteByte(src[i])
		i++
	}
	return b.String()
}

func isRustIdentChar(ch byte) bool {
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_'
}

// nextBracedBlock returns the contents of the first {...} block starting after pos, stopping if a
// top-level semicolon is seen first.
func nextBracedBlock(src string, pos int) (string, bool) {
	n := len(src)
	open := -1
	for i := pos; i < n; i++ {
		if src[i] == ';' {
			return "", false
		}
		if src[i] == '{' {
			open = i
			break
		}
	}
	if open < 0 {
		return "", false
	}
	depth := 1
	for i := open + 1; i < n; i++ {
		switch src[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return src[open+1 : i], true
			}
		}
	}
	return "", false
}

// addRustEnumVariants records variant names from the body of a pub enum.
func addRustEnumVariants(out map[string]bool, body string) {
	for _, entry := range splitTopLevel(body, ',') {
		s := strings.TrimSpace(entry)
		// Strip leading #[...] attributes.
		for strings.HasPrefix(s, "#[") {
			depth := 0
			end := -1
			for i := 1; i < len(s); i++ {
				switch s[i] {
				case '[':
					depth++
				case ']':
					depth--
					if depth == 0 {
						end = i
					}
				}
				if end >= 0 {
					break
				}
			}
			if end < 0 {
				break
			}
			s = strings.TrimSpace(s[end+1:])
		}
		// Variant name is the leading identifier before (, {, =, or whitespace.
		end := 0
		for end < len(s) && isRustIdentChar(s[end]) {
			end++
		}
		if end > 0 && rustIdent.MatchString(s[:end]) {
			out[s[:end]] = true
		}
	}
}

// addRustTraitMembers records method, associated type, and associated constant names in a pub trait.
func addRustTraitMembers(out map[string]bool, body string) {
	for _, m := range rustTraitMember.FindAllStringSubmatch(body, -1) {
		out[m[1]] = true
	}
}

// addRustUseTree parses a Rust use tree (handling nested braces, aliases with "as", and "self")
// and adds every exported identifier to out.
func addRustUseTree(out map[string]bool, parent, tree string) {
	for _, part := range splitTopLevel(tree, ',') {
		s := strings.TrimSpace(part)
		if s == "" {
			continue
		}
		if open := strings.IndexByte(s, '{'); open >= 0 && strings.HasSuffix(s, "}") {
			prefix := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s[:open]), "::"))
			nextParent := parent
			if prefix != "" {
				if _, after, ok := strings.CutLast(prefix, "::"); ok {
					nextParent = strings.TrimSpace(after)
				} else {
					nextParent = prefix
				}
			}
			addRustUseTree(out, nextParent, s[open+1:len(s)-1])
			continue
		}
		// Leaf: path [as alias]
		if lhs, alias, hasAlias := splitAsAlias(s); hasAlias {
			_ = lhs
			if alias != "_" && rustIdent.MatchString(alias) {
				out[alias] = true
			}
			continue
		}
		last := s
		if _, after, ok := strings.CutLast(s, "::"); ok {
			last = strings.TrimSpace(after)
		}
		if last == "self" {
			if parent != "" && parent != "self" && parent != "crate" && parent != "super" && rustIdent.MatchString(parent) {
				out[parent] = true
			}
			continue
		}
		if last != "*" && rustIdent.MatchString(last) {
			out[last] = true
		}
	}
}

// splitAsAlias splits "foo::Bar as Baz" on the keyword "as" surrounded by whitespace.
func splitAsAlias(s string) (lhs, rhs string, ok bool) {
	fields := strings.Fields(s)
	if len(fields) >= 3 && fields[len(fields)-2] == "as" {
		return strings.Join(fields[:len(fields)-2], " "), fields[len(fields)-1], true
	}
	return s, "", false
}

// splitTopLevel splits s on sep only when outside (), {}, and [].
func splitTopLevel(s string, sep byte) []string {
	var parts []string
	depth := 0
	start := 0
	for i := range len(s) {
		switch s[i] {
		case '(', '{', '[':
			depth++
		case ')', '}', ']':
			if depth > 0 {
				depth--
			}
		case sep:
			if depth == 0 {
				parts = append(parts, s[start:i])
				start = i + 1
			}
		}
	}
	parts = append(parts, s[start:])
	return parts
}

// rustFencedBlocks returns the contents of ```rust / ```rs fenced code blocks in body.
func rustFencedBlocks(body string) []string {
	var blocks []string
	var cur []string
	inRust := false
	inFence := false
	for line := range strings.SplitSeq(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(trimmed, "```"); ok {
			if !inFence {
				inFence = true
				lang := strings.TrimSpace(rest)
				inRust = lang == "rust" || lang == "rs"
				cur = nil
			} else {
				if inRust {
					blocks = append(blocks, strings.Join(cur, "\n"))
				}
				inFence = false
				inRust = false
				cur = nil
			}
			continue
		}
		if inRust {
			cur = append(cur, line)
		}
	}
	return blocks
}

// checkRustReferences fails for any backticked fw_<crate>::<Item> reference (in inline code spans
// or ```rust code blocks) that names an unknown crate or an item the crate does not export.
func checkRustReferences(t *testing.T, api rustAPI, body string) {
	t.Helper()
	var snippets []string
	for _, span := range inlineCode.FindAllStringSubmatch(withoutFences(body), -1) {
		snippets = append(snippets, span[1])
	}
	snippets = append(snippets, rustFencedBlocks(body)...)

	seen := map[string]bool{}
	for _, snippet := range snippets {
		for _, m := range rustRef.FindAllStringSubmatch(snippet, -1) {
			full, crateName, rest := m[0], m[1], m[2]
			if seen[full] {
				continue
			}
			seen[full] = true

			root, ok := api.rootExports[crateName]
			if !ok {
				t.Errorf("names %s, and there is no Rust crate %s in rust/crates", full, crateName)
				continue
			}
			all := api.crates[crateName]
			segments := splitRustPath(rest)
			for i, seg := range segments {
				target := all
				if i == 0 {
					target = root
				}
				if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") {
					for item := range strings.SplitSeq(seg[1:len(seg)-1], ",") {
						item = strings.TrimSpace(item)
						if item == "" || item == "self" {
							continue
						}
						if !target[item] {
							t.Errorf("names %s, and the Rust crate %s exports no %s", full, crateName, item)
						}
					}
					continue
				}
				if !target[seg] {
					t.Errorf("names %s, and the Rust crate %s exports no %s", full, crateName, seg)
				}
			}
		}
	}
}

// splitRustPath splits the remainder of a Rust path after "<crate>::" into path segments, skipping
// turbofish generic segments like "<Body>".
func splitRustPath(rest string) []string {
	var out []string
	for len(rest) > 0 {
		if strings.HasPrefix(rest, "{") {
			if end := strings.IndexByte(rest, '}'); end >= 0 {
				out = append(out, rest[:end+1])
				rest = strings.TrimPrefix(rest[end+1:], "::")
				continue
			}
		}
		if strings.HasPrefix(rest, "<") {
			if end := strings.IndexByte(rest, '>'); end >= 0 {
				rest = strings.TrimPrefix(rest[end+1:], "::")
				continue
			}
		}
		if idx := strings.Index(rest, "::"); idx >= 0 {
			if seg := rest[:idx]; seg != "" {
				out = append(out, seg)
			}
			rest = rest[idx+2:]
		} else {
			out = append(out, rest)
			break
		}
	}
	return out
}

// hasCrateMention reports whether text mentions crate as a standalone crate token (so fw-http does
// not match fw-httpclient).
func hasCrateMention(text, crate string) bool {
	re := regexp.MustCompile(`(?:^|[^a-z0-9-])` + regexp.QuoteMeta(crate) + `(?:$|[^a-z0-9-])`)
	return re.MatchString(text)
}

// TestEveryRustCrateIsDocumentedInStatus ensures every workspace crate under rust/crates/fw-* is
// documented in docs/STATUS.md and, when the sibling docs site is checked out, in its status.md or
// getting-started.mdx.
func TestEveryRustCrateIsDocumentedInStatus(t *testing.T) {
	entries, err := os.ReadDir(rustCratesDir)
	if err != nil {
		t.Skipf("no rust/crates folder beside the module (%v): nothing to check", err)
	}
	var crates []string
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "seroni-") {
			crates = append(crates, e.Name())
		}
	}
	if len(crates) == 0 {
		t.Fatal("rust/crates holds no seroni-* crate")
	}

	statusBytes, err := os.ReadFile(repoStatusFile)
	if err != nil {
		t.Fatalf("read %s: %v", repoStatusFile, err)
	}
	statusText := string(statusBytes)
	for _, crate := range crates {
		if !hasCrateMention(statusText, crate) {
			t.Errorf("docs/STATUS.md does not mention the Rust crate %s", crate)
		}
	}

	docsStatusPath := filepath.Join(docsPages, "framework", "status.md")
	docsStatusBytes, err := os.ReadFile(docsStatusPath)
	if err != nil {
		if os.IsNotExist(err) {
			t.Logf("the docs site is not checked out at %s: docs status check skipped", docsStatusPath)
			return
		}
		t.Fatalf("read %s: %v", docsStatusPath, err)
	}
	docsStatusText := string(docsStatusBytes)
	var gettingStartedText string
	if gsBytes, gsErr := os.ReadFile(filepath.Join(docsPages, "framework", "getting-started.mdx")); gsErr == nil {
		gettingStartedText = string(gsBytes)
	}
	for _, crate := range crates {
		if !hasCrateMention(docsStatusText, crate) && !hasCrateMention(gettingStartedText, crate) {
			t.Errorf("flowcatalyst-docs framework/status.md (and getting-started.mdx) does not mention the Rust crate %s", crate)
		}
	}
}

func TestRustAPIScanner(t *testing.T) {
	const src = `
// pub struct CommentedOut;
/* pub fn AlsoCommented() {} */
pub mod config;
pub struct Clock;
pub(crate) struct InternalOnly;
pub enum Outcome {
    #[allow(dead_code)]
    Ready(String),
    Failed,
}
pub trait Runner {
    fn execute(&self);
}
pub async fn launch() {}
pub const MAX_ITEMS: usize = 10;
pub type ResultAlias = Result<(), ()>;
pub use inner::{
    Alpha,
    Beta as BetaAlias,
    sub::{Gamma, self},
};
pub use crate::url_like;
const URL: &str = "https://example.com//not-a-comment";
const RAW: &str = r#"// not a comment /* either */"#;
#[macro_export]
macro_rules! fw_suite { () => {}; }
`
	all := map[string]bool{}
	root := map[string]bool{}
	parseRustSource(src, true, all, root)

	for _, want := range []string{
		"config", "Clock", "Outcome", "Runner", "launch", "MAX_ITEMS", "ResultAlias",
		"Alpha", "BetaAlias", "Gamma", "sub", "url_like", "fw_suite",
	} {
		if !root[want] || !all[want] {
			t.Errorf("expected %s to be recorded as a root export", want)
		}
	}
	for _, wantAllOnly := range []string{"Ready", "Failed", "execute"} {
		if !all[wantAllOnly] {
			t.Errorf("expected %s to be recorded in crate items", wantAllOnly)
		}
	}
	for _, unwanted := range []string{"CommentedOut", "AlsoCommented", "InternalOnly", "Beta", "URL", "RAW"} {
		if all[unwanted] || root[unwanted] {
			t.Errorf("did not expect %s to be recorded as exported", unwanted)
		}
	}

	if hasCrateMention("uses `fw-httpclient` only", "fw-http") {
		t.Error("fw-http must not match fw-httpclient")
	}
	if !hasCrateMention("uses `fw-http` and `fw-httpclient`", "fw-http") {
		t.Error("fw-http must match standalone `fw-http`")
	}
}
