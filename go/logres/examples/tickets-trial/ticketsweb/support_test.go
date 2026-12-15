package ticketsweb

import (
	"io"
	"path/filepath"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
)

func TestMain(m *testing.M) {
	ConfigDir = filepath.Join("..", "config")
	fwtest.Main(m)
}

// quiet is the output of a started application in a test.
func quiet() fw.Option { return fw.WithOutput(io.Discard, io.Discard) }
