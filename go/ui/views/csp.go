package views

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var hashPattern = regexp.MustCompile(`^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$`)

// sourcePattern is the rule of contract section 6 rule 1 (amended 2026-11-12 and 2026-12-18) for an
// extra image source or connect source, matched after ASCII upper case is lowered: an https origin,
// one optional leading wildcard label, host labels of letters, digits and hyphens, an optional
// port, nothing after.
var sourcePattern = regexp.MustCompile(`^https://(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:[1-9][0-9]{0,4})?$`)

// loopbackSourcePattern is the one other form a connect source may take, and only when the
// application says it runs in local or test (contract section 6 rule 1, amended 2026-12-18; section
// 21 rule 5): plain http on the host localhost or 127.0.0.1, with an optional port. There is no
// [::1]: a policy cannot name an IPv6 address (a browser ignores such a source), so a platform that
// listens there is named as localhost.
var loopbackSourcePattern = regexp.MustCompile(`^http://(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?$`)

// CSP returns the Content-Security-Policy of a server-rendered document, exactly as contract
// server-rendered-ui.md section 6 rule 1 writes it:
//
//	default-src 'self'; script-src 'self' 'unsafe-eval'[ '<hash>']...; style-src 'self'; style-src-attr
//	'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none';
//	base-uri 'none'; form-action 'self'; object-src 'none'
//
// 'unsafe-eval' is there because Datastar compiles every data-* expression with the Function
// constructor (its 1.0.5 bundle has no CSP-safe build); style-src-attr because a few kit components
// carry style attributes. Nothing else is relaxed: there is no inline script, so no nonce, and an
// injected script element is still refused. A document that loads the code editor or the diagram
// script gets 'unsafe-inline' in style-src too, because both write a <style> element ([WithScripts],
// [WithDocumentScripts]). scriptHashes are the hashes of an application's own
// inline scripts (normally none), each sha256-, sha384- or sha512- followed by base64 and given
// without quotes; a malformed one is an error.
//
// Because of 'unsafe-eval' the policy is weaker against an XSS that can write attribute values than
// the single-page application's strict policy. The module escapes every dynamic value so that such a
// hole is not expected to exist; the policy is the second line, not the first.
//
// [CSPWithImageSources] is the same policy with extra image hosts, [CSPWithSources] with extra
// image hosts and extra hosts a script may connect to, [CSPWithLoopbackSources] the last for an
// application running in local or test.
func CSP(scriptHashes ...string) (string, error) {
	return CSPWithImageSources(scriptHashes, nil)
}

// CSPWithImageSources is [CSP] with extra image sources after img-src 'self' data: (contract
// section 6 rule 1, amended 2026-11-12), for example the tile server of a map:
//
//	img-src 'self' data: https://tile.openstreetmap.org
//
// Each source is an https origin, https://host or https://host:port, optionally with one leading
// wildcard label (https://*.example.org): host labels of letters, digits and hyphens, a port of 1 to
// 65535, nothing after the authority (no path, query or fragment, not even a trailing slash), no
// user-info. ASCII upper case is lowered; duplicates collapse to the first; the given order is kept.
// Anything else (a bare *, a bare scheme, data:, blob:, http, whitespace, quotes, commas,
// semicolons) is an error. With no image sources the policy is exactly CSP's.
func CSPWithImageSources(scriptHashes, imageSources []string) (string, error) {
	return CSPWithSources(scriptHashes, imageSources, nil)
}

// CSPWithSources is [CSPWithImageSources] with extra connect sources after connect-src 'self'
// (contract section 6 rule 1, amended 2026-12-18): the origins a script of the page may send
// requests to, for example the platform's push gateway, which the <fc-push> element listens at:
//
//	connect-src 'self' https://platform.example.com
//
// A connect source follows the rule of an image source, to the letter: an https origin, one
// optional leading wildcard label, a port of 1 to 65535, nothing after the authority, ASCII upper
// case lowered, duplicates collapsed to the first, the given order kept, anything else an error.
// With no connect sources the policy is exactly CSPWithImageSources'.
func CSPWithSources(scriptHashes, imageSources, connectSources []string) (string, error) {
	return policy(scriptHashes, imageSources, connectSources, false)
}

// CSPWithLoopbackSources is [CSPWithSources] for an application running in local or test, where the
// platform may be on the developer's own machine (contract section 21 rule 5): a connect source may
// also be plain http on a loopback host, http://localhost or http://127.0.0.1 with an optional port
// of 1 to 65535 and nothing after:
//
//	connect-src 'self' http://localhost:8080
//
// Every other plain-http source is still an error, and so is http://[::1]: a policy cannot name an
// IPv6 address, so the browser would ignore the source and block the request. An image source is
// never plain http. The application's wiring chooses this function from its environment
// ([WithLoopbackConnectSources]); nothing here reads the environment.
func CSPWithLoopbackSources(scriptHashes, imageSources, connectSources []string) (string, error) {
	return policy(scriptHashes, imageSources, connectSources, true)
}

// styleScripts are the island scripts that write a <style> element: CodeMirror for its layout and
// Mermaid into its drawing. Without it the editor has no form and a diagram is black shapes.
var styleScripts = []string{"fc-code-editor.js", "fc-diagram.js"}

// withInlineStyles is the policy of a document that loads one of [styleScripts] (contract section 6
// rule 1, amended 2026-12-24): style-src also takes 'unsafe-inline', and nothing else changes.
func withInlineStyles(policy string) string {
	return strings.Replace(policy, "; style-src 'self';", "; style-src 'self' 'unsafe-inline';", 1)
}

func policy(scriptHashes, imageSources, connectSources []string, loopback bool) (string, error) {
	var script strings.Builder
	script.WriteString("script-src 'self' 'unsafe-eval'")
	for _, h := range scriptHashes {
		if !hashPattern.MatchString(h) {
			return "", errors.New("views: a script hash must be sha256-, sha384- or sha512- followed by base64, without quotes")
		}
		fmt.Fprintf(&script, " '%s'", h)
	}
	img, err := sourceList("img-src 'self' data:", "image", imageSources, false)
	if err != nil {
		return "", err
	}
	connect, err := sourceList("connect-src 'self'", "connect", connectSources, loopback)
	if err != nil {
		return "", err
	}
	return "default-src 'self'; " + script.String() +
		"; style-src 'self'; style-src-attr 'unsafe-inline'; " + img + "; font-src 'self'; " +
		connect + "; frame-ancestors 'none'; base-uri 'none'; form-action 'self';" +
		" object-src 'none'", nil
}

// sourceList is a directive followed by its extra sources: each checked, lower-cased, once, in the
// given order. kind names the sources in an error ("image", "connect"). loopback also accepts a
// plain-http loopback origin.
func sourceList(directive, kind string, sources []string, loopback bool) (string, error) {
	var b strings.Builder
	b.WriteString(directive)
	var seen []string
	for _, s := range sources {
		src, err := extraSource(kind, s, loopback)
		if err != nil {
			return "", err
		}
		if !slices.Contains(seen, src) {
			seen = append(seen, src)
			b.WriteString(" " + src)
		}
	}
	return b.String(), nil
}

// extraSource checks one extra image or connect source and returns it lower-cased. Only ASCII
// letters are lowered (strings.ToLower would turn the Kelvin sign into k); anything else outside
// the rule's characters fails the pattern.
func extraSource(kind, s string, loopback bool) (string, error) {
	lower := []byte(s)
	for i, c := range lower {
		if c >= 'A' && c <= 'Z' {
			lower[i] = c + ('a' - 'A')
		}
	}
	src := string(lower)
	isLoopback := loopbackSourcePattern.MatchString(src)
	ok := sourcePattern.MatchString(src) || (loopback && isLoopback)
	if ok {
		if i := strings.LastIndexByte(src, ':'); i > len("https") {
			port, err := strconv.Atoi(src[i+1:])
			ok = err == nil && port <= 65535
		}
	}
	if !ok && isLoopback && kind == "connect" {
		return "", fmt.Errorf("views: connect source %q is plain http on a loopback host, which the policy takes only "+
			"for an application running in local or test (WithLoopbackConnectSources)", s)
	}
	if !ok {
		return "", fmt.Errorf("views: %s source %q must be an https origin, https://host or https://host:port, "+
			"optionally with one leading wildcard label (https://*.example.org), with nothing after the host or port", kind, s)
	}
	return src, nil
}
