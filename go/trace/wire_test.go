package trace_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/trace"
)

// The wire format of the tracing contract, section 2: W3C Trace Context, level 1.

const (
	traceHex = "4bf92f3577b34da6a3ce929d0e0e4736"
	spanHex  = "00f067aa0ba902b7"
)

func TestATraceparentIsReadAndWrittenBack(t *testing.T) {
	t.Parallel()
	for _, flags := range []string{"00", "01"} {
		in := "00-" + traceHex + "-" + spanHex + "-" + flags
		c, ok := trace.ParseTraceparent(in)
		if !ok {
			t.Fatalf("%s was refused", in)
		}
		if c.TraceID.String() != traceHex || c.SpanID.String() != spanHex || c.Sampled != (flags == "01") {
			t.Errorf("%s read as %+v", in, c)
		}
		if got := c.Traceparent(); got != in {
			t.Errorf("written back as %s, want %s", got, in)
		}
	}
}

func TestOnlyTheSampledBitOfTheFlagsIsRead(t *testing.T) {
	t.Parallel()
	c, ok := trace.ParseTraceparent("00-" + traceHex + "-" + spanHex + "-fe")
	if !ok || c.Sampled {
		t.Errorf("flags fe: ok %v sampled %v, want read and not sampled", ok, c.Sampled)
	}
	c, ok = trace.ParseTraceparent("00-" + traceHex + "-" + spanHex + "-03")
	if !ok || !c.Sampled || c.Traceparent() != "00-"+traceHex+"-"+spanHex+"-01" {
		t.Errorf("flags 03: ok %v, written back %s", ok, c.Traceparent())
	}
}

func TestAnInvalidTraceparentIsAbsent(t *testing.T) {
	t.Parallel()
	for name, in := range map[string]string{
		"empty":                    "",
		"too short":                "00-" + traceHex + "-" + spanHex + "-0",
		"version ff":               "ff-" + traceHex + "-" + spanHex + "-01",
		"version 00 with more":     "00-" + traceHex + "-" + spanHex + "-01-extra",
		"a later version, no dash": "01-" + traceHex + "-" + spanHex + "-01extra",
		"upper-case trace id":      "00-" + strings.ToUpper(traceHex) + "-" + spanHex + "-01",
		"upper-case span id":       "00-" + traceHex + "-" + strings.ToUpper(spanHex) + "-01",
		"an all-zero trace id":     "00-" + strings.Repeat("0", 32) + "-" + spanHex + "-01",
		"an all-zero span id":      "00-" + traceHex + "-" + strings.Repeat("0", 16) + "-01",
		"not hexadecimal":          "00-" + strings.Repeat("g", 32) + "-" + spanHex + "-01",
		"flags not hexadecimal":    "00-" + traceHex + "-" + spanHex + "-zz",
		"the wrong separators":     "00_" + traceHex + "_" + spanHex + "_01",
		"a version that is not":    "0x-" + traceHex + "-" + spanHex + "-01",
	} {
		if c, ok := trace.ParseTraceparent(in); ok {
			t.Errorf("%s: %q was read as %+v", name, in, c)
		}
	}
}

func TestALaterVersionIsReadByItsFirstFields(t *testing.T) {
	t.Parallel()
	c, ok := trace.ParseTraceparent("01-" + traceHex + "-" + spanHex + "-01-what-comes-later")
	if !ok || c.TraceID.String() != traceHex || !c.Sampled {
		t.Errorf("ok %v, %+v", ok, c)
	}
	if _, ok := trace.ParseTraceparent("cc-" + traceHex + "-" + spanHex + "-00"); !ok {
		t.Error("a later version of exactly 55 characters was refused")
	}
}

func TestHeadersAreExtractedAndInjected(t *testing.T) {
	t.Parallel()
	in := http.Header{}
	in.Set("traceparent", "00-"+traceHex+"-"+spanHex+"-01")
	in.Add("tracestate", "vendor=a")
	in.Add("tracestate", "other=b")
	c, ok := trace.Extract(in)
	if !ok || c.State != "vendor=a,other=b" {
		t.Fatalf("ok %v, state %q", ok, c.State)
	}
	out := http.Header{}
	trace.Inject(out, c)
	if out.Get("traceparent") != "00-"+traceHex+"-"+spanHex+"-01" || out.Get("tracestate") != "vendor=a,other=b" {
		t.Errorf("injected %v", out)
	}
	empty := http.Header{}
	trace.Inject(empty, trace.SpanContext{})
	if len(empty) != 0 {
		t.Errorf("an invalid context wrote %v", empty)
	}
}

func TestTwoTraceparentHeadersAreNoContext(t *testing.T) {
	t.Parallel()
	h := http.Header{}
	h.Add("traceparent", "00-"+traceHex+"-"+spanHex+"-01")
	h.Add("traceparent", "00-"+traceHex+"-"+spanHex+"-01")
	if _, ok := trace.Extract(h); ok {
		t.Error("two traceparent headers were read")
	}
	if _, ok := trace.Extract(http.Header{}); ok {
		t.Error("no header was read as a context")
	}
}

func TestATracestateThatMayNotBePassedOnIsDropped(t *testing.T) {
	t.Parallel()
	for name, state := range map[string]string{
		"longer than 512 characters": "k=" + strings.Repeat("v", 511),
		"a control character":        "k=a\tb",
		"not ASCII":                  "k=é",
	} {
		h := http.Header{}
		h.Set("traceparent", "00-"+traceHex+"-"+spanHex+"-00")
		h.Set("tracestate", state)
		c, ok := trace.Extract(h)
		if !ok || c.State != "" {
			t.Errorf("%s: ok %v, state %q, want the context without a state", name, ok, c.State)
		}
	}
	if !trace.ValidState("k=" + strings.Repeat("v", 510)) {
		t.Error("512 characters were refused")
	}
}

func TestTheFrameworksEntrySaysWhenARowWasWritten(t *testing.T) {
	t.Parallel()
	written := time.Date(2026, 12, 3, 9, 30, 0, 750_000_000, time.UTC)
	state := trace.StateWrittenAt("vendor=a, fw=t1 ,other=b", written)
	if state != "fw=t1796290200,vendor=a,other=b" {
		t.Errorf("state %q", state)
	}
	got, ok := trace.WrittenAt(state)
	if !ok || !got.Equal(written.Truncate(time.Second)) {
		t.Errorf("read %v %v, want %v", got, ok, written.Truncate(time.Second))
	}
	if s := trace.StateWrittenAt("", written); s != "fw=t1796290200" {
		t.Errorf("from an empty state: %q", s)
	}
}

func TestTheFrameworksEntryDropsEntriesFromTheEndToFit(t *testing.T) {
	t.Parallel()
	long := "a=" + strings.Repeat("x", 300) + ",b=" + strings.Repeat("y", 300)
	state := trace.StateWrittenAt(long, time.Unix(1_796_290_200, 0))
	if state != "fw=t1796290200,a="+strings.Repeat("x", 300) {
		t.Errorf("state of %d characters: %.40s...", len(state), state)
	}
}

func TestAnOutgoingCallDropsTheFrameworksEntry(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"":                                "",
		"vendor=a":                        "vendor=a",
		"fw=t1796290200":                  "",
		"fw=t1796290200,vendor=a,other=b": "vendor=a,other=b",
		"vendor=a, fw=t1 ,other=b":        "vendor=a,other=b",
		"vendorfw=t1":                     "vendorfw=t1",
	} {
		if got := trace.StateWithoutWrittenAt(in); got != want {
			t.Errorf("StateWithoutWrittenAt(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAMissingOrMalformedEntryIsNoInstant(t *testing.T) {
	t.Parallel()
	for name, state := range map[string]string{
		"no state":            "",
		"another party's":     "vendor=t1796290200",
		"no letter":           "fw=1796290200",
		"not a number":        "fw=tsoon",
		"negative":            "fw=t-5",
		"nothing after the t": "fw=t",
		"too long":            "fw=t1234567890123",
	} {
		if at, ok := trace.WrittenAt(state); ok {
			t.Errorf("%s: %q read as %v", name, state, at)
		}
	}
}
