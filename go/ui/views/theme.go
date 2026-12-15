package views

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/theme"
)

// ClientTheme is a client's override of the application's theme (contract server-rendered-ui.md section 18
// rules 9 to 12): token values for the light and the dark mode, and the shell's logo. Its JSON is the form a
// client setting holds:
//
//	{"tokens": {"root": {"--primary": "#1d4ed8"}, "dark": {"--primary": "#60a5fa"}},
//	 "brand": {"name": "...", "logoUrl": "...", "logoSvg": "", "logoHeight": 28}}
type ClientTheme struct {
	Tokens theme.Values `json:"tokens"`
	Brand  kit.Brand    `json:"brand"`
}

// Limits of a client's brand (contract section 18 rule 11).
const (
	MaxBrandNameRunes   = 100
	MaxBrandLogoURL     = 2048
	MaxBrandLogoSVG     = 32 << 10
	MaxBrandLogoHeight  = 128
	clientThemeFileName = "client/theme.css"
)

// Problem is "" when the tokens pass [theme.Values.Problem] and the brand its limits: a name of at most 100
// characters; a logo URL that is empty, a local path or an absolute http or https URL of at most 2048
// characters without white space or control characters; SVG markup of at most 32 KiB that contains "<svg"; a
// logo height of 0 to 128. Otherwise it says what is wrong, without the values. It has the signature of a
// client setting's rule (clientsettings.Setting.WithRule(views.ClientTheme.Problem)).
func (c ClientTheme) Problem() string {
	if p := c.Tokens.Problem(); p != "" {
		return p
	}
	b := c.Brand
	if utf8.RuneCountInString(b.Name) > MaxBrandNameRunes {
		return fmt.Sprintf("the brand name has more than %d characters", MaxBrandNameRunes)
	}
	if b.LogoURL != "" && !brandURL(b.LogoURL) {
		return "the brand logo URL must be a local path or an absolute http or https URL"
	}
	if b.LogoSVG != "" && (len(b.LogoSVG) > MaxBrandLogoSVG || !strings.Contains(b.LogoSVG, "<svg")) {
		return fmt.Sprintf("the brand logo SVG must contain <svg and have at most %d bytes", MaxBrandLogoSVG)
	}
	if b.LogoHeight < 0 || b.LogoHeight > MaxBrandLogoHeight {
		return fmt.Sprintf("the brand logo height must be 0 to %d", MaxBrandLogoHeight)
	}
	return ""
}

func brandURL(s string) bool {
	if len(s) > MaxBrandLogoURL {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] <= 0x20 || s[i] == 0x7f {
			return false
		}
	}
	if ds.IsLocalPath(s) {
		return true
	}
	u, err := url.Parse(s)
	if err != nil || u == nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil
}

// WithClientTheme lets each client override token values and the shell's logo (contract section 18 rules 9 to
// 12). source returns the request's client's theme; the zero value is "no override". A document whose theme has
// tokens links its stylesheet ([Views.ClientThemePath], with ?v= its version) after every other stylesheet; the
// route that serves it is [Views.ClientThemeHandler], which calls source with its own request, so a page only
// ever loads its own client's values. A theme that fails [ClientTheme.Problem], and an error from source, drop
// the override (the page renders with the application's theme): report is told, with an error that holds no
// value (nil ignores it). Without this option no source is called and documents are unchanged.
func WithClientTheme(source func(*http.Request) (ClientTheme, error), report func(*http.Request, error)) Option {
	return func(c *config) {
		c.clientTheme = source
		c.reportTheme = report
	}
}

// WithTheme links the application's theme, an asset name (a CSS file added with assets.WithFiles), after the
// look's stylesheet and before those of [WithStylesheets] (contract section 18 rules 7 and 8). [New] fails when
// the name is not a CSS asset or the file fails [theme.CheckFile].
func WithTheme(name string) Option { return func(c *config) { c.theme = name } }

// ClientThemePath is the path of the client stylesheet's route: the assets' prefix and "client/theme.css".
func (v *Views) ClientThemePath() string { return v.assets.Prefix() + clientThemeFileName }

// clientThemeFor is the request's client theme and its stylesheet ("" when it has no tokens); a failing source
// or a refused theme is reported and gives the zero theme.
func (v *Views) clientThemeFor(r *http.Request) (ClientTheme, string, error) {
	if v.clientTheme == nil {
		return ClientTheme{}, "", nil
	}
	ct, err := v.clientTheme(r)
	if err != nil {
		return ClientTheme{}, "", fmt.Errorf("%w: %w", errThemeSource, err)
	}
	if p := ct.Problem(); p != "" {
		return ClientTheme{}, "", errors.New("views: the client theme is refused: " + p)
	}
	if ct.Tokens.Empty() {
		return ct, "", nil
	}
	return ct, ct.Tokens.CSS(), nil
}

// errThemeSource marks a failure of the client theme's source, as opposed to a refused theme.
var errThemeSource = errors.New("views: the client theme's source failed")

func (v *Views) report(r *http.Request, err error) {
	if v.reportTheme != nil {
		v.reportTheme(r, err)
	}
}

// cssVersion is the first 12 hex digits of the stylesheet's sha256 (its ?v=) and its ETag.
func cssVersion(css string) (version, etag string) {
	sum := sha256.Sum256([]byte(css))
	h := hex.EncodeToString(sum[:])
	return h[:12], `"` + h[:32] + `"`
}

// ClientThemeHandler serves the request's client's stylesheet at [Views.ClientThemePath] (contract section 18
// rule 10): text/css with an ETag; Cache-Control "private, max-age=31536000, immutable" when the request's v is
// the stylesheet's current version and "private, no-cache" otherwise; 404 when the client has no tokens, the
// theme is refused or no source is configured; 503 with no-store when the source fails. Mount it where the
// request's client can be resolved (fwui registers it with the context resolved).
func (v *Views) ClientThemeHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		h := w.Header()
		_, css, err := v.clientThemeFor(r)
		if err != nil {
			v.report(r, err)
			if errors.Is(err, errThemeSource) {
				h.Set("Cache-Control", "no-store")
				http.Error(w, "the theme is unavailable", http.StatusServiceUnavailable)
				return
			}
		}
		if css == "" {
			h.Set("Cache-Control", "private, no-cache")
			http.NotFound(w, r)
			return
		}
		version, etag := cssVersion(css)
		if r.URL.Query().Get("v") == version {
			h.Set("Cache-Control", "private, max-age=31536000, immutable")
		} else {
			h.Set("Cache-Control", "private, no-cache")
		}
		h.Set("ETag", etag)
		h.Set("X-Content-Type-Options", "nosniff")
		if matchesETag(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		h.Set("Content-Type", "text/css; charset=utf-8")
		h.Set("Content-Length", strconv.Itoa(len(css)))
		if r.Method == http.MethodHead {
			return
		}
		// The stylesheet is built only from values that passed the strict grammar (theme.Values.Problem), and
		// it is served as text/css with nosniff.
		_, _ = w.Write([]byte(css)) //nolint:gosec // G705: every value passed theme.CheckValue's grammar
	})
}

// matchesETag reports whether an If-None-Match header names the etag: "*", the tag, or W/ and the tag.
func matchesETag(header, etag string) bool {
	for part := range strings.SplitSeq(header, ",") {
		t := strings.TrimSpace(part)
		if t == "*" || t == etag || t == "W/"+etag {
			return true
		}
	}
	return false
}
