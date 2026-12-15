// Package pgembed starts an embedded PostgreSQL server for tests and tools (version 18 unless
// FW_EMBEDDED_POSTGRES_VERSION names another supported one): on a free port in a temporary
// directory, never on the platform's development ports (15432 for PostgreSQL, 8080 for HTTP).
// fwtest and sqlfw share it.
package pgembed

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	embeddedpostgres "github.com/fergusstrange/embedded-postgres"

	"seroni.logres.io/go/internal/stdoutlock"
)

// Ports nobody started here may touch: the platform's development PostgreSQL and its HTTP server.
const (
	devDatabasePort = 15432
	devHTTPPort     = 8080
)

// AllowedPort reports whether p may be used by a server started here.
func AllowedPort(p int) bool { return p != devDatabasePort && p != devHTTPPort }

// FreePort returns a TCP port on 127.0.0.1 that was free a moment ago, never 15432 or 8080.
func FreePort() (int, error) {
	for range 20 {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return 0, fmt.Errorf("free port: %w", err)
		}
		addr, ok := l.Addr().(*net.TCPAddr)
		_ = l.Close()
		if !ok {
			return 0, errors.New("free port: not a TCP address")
		}
		if AllowedPort(addr.Port) {
			return addr.Port, nil
		}
	}
	return 0, errors.New("free port: only reserved ports were offered")
}

// CheckURL refuses a server URL that must not be used: one that does not parse, is not a
// postgres:// URL, or points at port 15432, the development database. name is the setting the
// URL came from, for the message.
func CheckURL(name, raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("%s does not parse: %w", name, err)
	}
	if u.Scheme != "postgres" && u.Scheme != "postgresql" {
		return fmt.Errorf("%s must be a postgres:// URL, got scheme %q", name, u.Scheme)
	}
	port := u.Port()
	if port == "" {
		port = "5432"
	}
	if n, err := strconv.Atoi(port); err != nil || n == devDatabasePort {
		return fmt.Errorf("%s points at port %s; this never uses the development database on %d", name, port, devDatabasePort)
	}
	return nil
}

// EnvVersion names the variable that chooses the PostgreSQL major version of the embedded server:
// one of the supported versions, see [Version]. Unset or empty is [DefaultVersion].
const EnvVersion = "FW_EMBEDDED_POSTGRES_VERSION"

// Version is a supported PostgreSQL major version of the embedded server.
type Version string

// The supported versions: the newest, which is the default, and the oldest the framework claims
// to work on (the floor). Others the library could start are not claimed.
const (
	V17 Version = "17"
	V18 Version = "18"
)

// DefaultVersion is the version used when [EnvVersion] is not set.
const DefaultVersion = V18

// Versions returns every supported version, oldest first.
func Versions() []Version { return []Version{V17, V18} }

// Major returns the version's major number, for messages and comparisons.
func (v Version) Major() int {
	switch v {
	case V17:
		return 17
	case V18:
		return 18
	}
	return 0 // a value outside the set; ParseVersion never returns one
}

// library returns the embedded-postgres version that carries v's binaries.
func (v Version) library() (embeddedpostgres.PostgresVersion, bool) {
	switch v {
	case V17:
		return embeddedpostgres.V17, true
	case V18:
		return embeddedpostgres.V18, true
	}
	return "", false
}

// ParseVersion reads a version setting: empty is [DefaultVersion], a supported major version is
// itself, and anything else is an error naming [EnvVersion], the value and the accepted values.
func ParseVersion(raw string) (Version, error) {
	if raw == "" {
		return DefaultVersion, nil
	}
	v := Version(raw)
	switch v {
	case V17, V18:
		return v, nil
	}
	accepted := make([]string, 0, len(Versions()))
	for _, a := range Versions() {
		accepted = append(accepted, string(a))
	}
	return "", fmt.Errorf("%s is %q; accepted values are %s (unset is %s)",
		EnvVersion, raw, strings.Join(accepted, ", "), DefaultVersion)
}

// ConfiguredVersion returns the version chosen by [EnvVersion], or an error when it is not a
// supported one.
func ConfiguredVersion() (Version, error) {
	return ParseVersion(os.Getenv(EnvVersion)) //nolint:forbidigo // a test and tool helper reads its own setting from the environment
}

// Start starts an embedded PostgreSQL server of the version [ConfiguredVersion] gives (18 when
// the variable is unset) and returns what [StartVersion] does.
func Start(ctx context.Context) (string, func(), error) {
	v, err := ConfiguredVersion()
	if err != nil {
		return "", nil, err
	}
	return StartVersion(ctx, v)
}

// StartVersion starts an embedded PostgreSQL server of version v on a free port in a temporary
// directory and returns the postgres:// URL of its maintenance database "postgres" (user postgres,
// password postgres). stop shuts the server down and removes the directory; call it exactly once.
func StartVersion(ctx context.Context, v Version) (string, func(), error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	lib, ok := v.library()
	if !ok {
		_, err := ParseVersion(string(v))
		if err == nil {
			err = fmt.Errorf("%s: version %q has no binaries", EnvVersion, v)
		}
		return "", nil, err
	}
	tmp, err := os.MkdirTemp("", "fw-pg-*")
	if err != nil {
		return "", nil, err
	}
	port, err := FreePort()
	if err != nil {
		_ = os.RemoveAll(tmp)
		return "", nil, err
	}
	var log bytes.Buffer // the server's own output, shown only when it fails to start
	cfg := config(lib, &log, port, tmp)
	if bin, ok := sharedBinaries(lib); ok {
		cfg = cfg.BinariesPath(bin)
	}
	pg := embeddedpostgres.NewDatabase(cfg)
	if err := pg.Start(); err != nil {
		_ = os.RemoveAll(tmp)
		return "", nil, fmt.Errorf("start embedded PostgreSQL %s on port %d: %w\n%s", v, port, err, log.String())
	}
	return fmt.Sprintf("postgres://postgres:postgres@127.0.0.1:%d/postgres", port), func() {
		_ = pg.Stop()
		_ = os.RemoveAll(tmp)
	}, nil
}

// config is the server's configuration for version: on port, with its data and runtime directories under tmp.
func config(version embeddedpostgres.PostgresVersion, log *bytes.Buffer, port int, tmp string) embeddedpostgres.Config {
	// DefaultConfig reads os.Stdout, which jetgen may be replacing.
	stdoutlock.Lock()
	cfg := embeddedpostgres.DefaultConfig()
	stdoutlock.Unlock()
	return cfg.
		Version(version).
		Logger(log).
		Port(uint32(port)). //nolint:gosec // a TCP port fits in uint32
		DataPath(filepath.Join(tmp, "data")).
		RuntimePath(filepath.Join(tmp, "runtime")).
		Username("postgres").Password("postgres").Database("postgres").
		StartTimeout(90 * time.Second)
}

// sharedBinaries returns the directory that holds one unpacked copy of the PostgreSQL binaries for
// this machine, unpacking it first when there is none; false when it cannot be had, and the server
// then unpacks its own copy as it always did.
//
// The library unpacks the PostgreSQL archive into the runtime directory on every start, and every
// test package starts a server of its own: under the race detector that unpack was most of what a
// database test package took. The copy is in <user cache dir>/flowcatalyst-framework/pgembed/
// postgres-<full version, such as 17.5.0>-<os>-<arch>, so each version has its own and none collides;
// deleting it is always safe.
//
// A cold cache is filled without a lock: this process unpacks into a directory of its own beside
// the final one (by starting and stopping a throwaway server there, which is the only way the
// library unpacks) and renames it into place. A rename is atomic, so the final directory is either
// absent or complete, and when two processes unpack at once one rename wins and the other copy is
// removed.
func sharedBinaries(version embeddedpostgres.PostgresVersion) (string, bool) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", false
	}
	root := filepath.Join(cache, "flowcatalyst-framework", "pgembed")
	dir := filepath.Join(root, fmt.Sprintf("postgres-%s-%s-%s", version, runtime.GOOS, runtime.GOARCH))
	if isDir(dir) {
		return dir, true
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return "", false
	}
	staging, err := os.MkdirTemp(root, "unpacking-*")
	if err != nil {
		return "", false
	}
	defer func() { _ = os.RemoveAll(staging) }() // gone already when the rename took it
	port, err := FreePort()
	if err != nil {
		return "", false
	}
	var log bytes.Buffer
	bin := filepath.Join(staging, "bin")
	pg := embeddedpostgres.NewDatabase(config(version, &log, port, filepath.Join(staging, "run")).BinariesPath(bin))
	if err := pg.Start(); err != nil {
		return "", false
	}
	if err := pg.Stop(); err != nil {
		return "", false
	}
	if err := os.Rename(bin, dir); err != nil && !isDir(dir) {
		return "", false
	}
	return dir, true
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info == nil {
		return false
	}
	return info.IsDir()
}
