package httpclient

import (
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

type vectorPolicy struct {
	FailureRateThreshold *int   `json:"failureRateThreshold"`
	MinimumAttempts      *int   `json:"minimumAttempts"`
	WindowSize           *int   `json:"windowSize"`
	WindowAgeMs          *int64 `json:"windowAgeMs"`
	OpenDurationMs       *int64 `json:"openDurationMs"`
	MaxOpenDurationMs    *int64 `json:"maxOpenDurationMs"`
	HalfOpenProbes       *int   `json:"halfOpenProbes"`
	SuccessesToClose     *int   `json:"successesToClose"`
	FailureStatuses      []int  `json:"failureStatuses"`
}

// overlay applies the vector's fields over the defaults.
func (v vectorPolicy) overlay() CircuitBreakerPolicy {
	p := DefaultCircuitBreaker()
	if v.FailureRateThreshold != nil {
		p.FailureRateThreshold = *v.FailureRateThreshold
	}
	if v.MinimumAttempts != nil {
		p.MinimumAttempts = *v.MinimumAttempts
	}
	if v.WindowSize != nil {
		p.WindowSize = *v.WindowSize
	}
	if v.WindowAgeMs != nil {
		p.WindowAge = time.Duration(*v.WindowAgeMs) * time.Millisecond
	}
	if v.OpenDurationMs != nil {
		p.OpenDuration = time.Duration(*v.OpenDurationMs) * time.Millisecond
	}
	if v.MaxOpenDurationMs != nil {
		p.MaxOpenDuration = time.Duration(*v.MaxOpenDurationMs) * time.Millisecond
	}
	if v.HalfOpenProbes != nil {
		p.HalfOpenProbes = *v.HalfOpenProbes
	}
	if v.SuccessesToClose != nil {
		p.SuccessesToClose = *v.SuccessesToClose
	}
	if v.FailureStatuses != nil {
		p.FailureStatuses = v.FailureStatuses
	}
	return p
}

// TestCircuitBreakerVectors runs conformance/httpclient/circuit-breaker.json (resilience contract
// section 5; written by the Go build, Java compares).
func TestCircuitBreakerVectors(t *testing.T) {
	var v struct {
		Defaults struct {
			vectorPolicy
		} `json:"defaults"`
		PolicyChecks []struct {
			Policy   vectorPolicy `json:"policy"`
			Accepted bool         `json:"accepted"`
		} `json:"policyChecks"`
		Outcomes []struct {
			Policy  *vectorPolicy `json:"policy"`
			Status  int           `json:"status"`
			Kind    string        `json:"kind"`
			Outcome string        `json:"outcome"`
		} `json:"outcomes"`
		Cases []struct {
			Name   string       `json:"name"`
			Policy vectorPolicy `json:"policy"`
			Steps  []struct {
				At      int64  `json:"at"`
				Op      string `json:"op"`
				As      string `json:"as"`
				Permit  string `json:"permit"`
				Outcome string `json:"outcome"`
				Expect  struct {
					Permit       string `json:"permit"`
					RetryAfterMs *int64 `json:"retryAfterMs"`
					State        string `json:"state"`
				} `json:"expect"`
			} `json:"steps"`
		} `json:"cases"`
	}
	conformance.ReadJSON(t, "httpclient/circuit-breaker.json", &v)
	if len(v.Cases) == 0 || len(v.PolicyChecks) == 0 || len(v.Outcomes) == 0 {
		t.Fatal("the vector is empty")
	}

	t.Run("defaults", func(t *testing.T) {
		got, want := DefaultCircuitBreaker(), v.Defaults.overlay()
		if got.FailureRateThreshold != want.FailureRateThreshold || got.MinimumAttempts != want.MinimumAttempts ||
			got.WindowSize != want.WindowSize || got.WindowAge != want.WindowAge || got.OpenDuration != want.OpenDuration ||
			got.MaxOpenDuration != want.MaxOpenDuration || got.HalfOpenProbes != want.HalfOpenProbes ||
			got.SuccessesToClose != want.SuccessesToClose || len(got.FailureStatuses) != len(want.FailureStatuses) {
			t.Fatalf("defaults %+v, vector %+v", got, want)
		}
		for i := range got.FailureStatuses {
			if got.FailureStatuses[i] != want.FailureStatuses[i] {
				t.Fatalf("failureStatuses %v, vector %v", got.FailureStatuses, want.FailureStatuses)
			}
		}
	})

	for i, c := range v.PolicyChecks {
		err := c.Policy.overlay().Validate()
		if (err == nil) != c.Accepted {
			t.Errorf("policyChecks[%d] %+v: accepted=%v, vector says %v (%v)", i, c.Policy, err == nil, c.Accepted, err)
		}
	}

	for i, o := range v.Outcomes {
		p := DefaultCircuitBreaker()
		if o.Policy != nil {
			p = o.Policy.overlay()
		}
		var got outcome
		if o.Kind != "" {
			got = p.classify(0, kindOfName(t, o.Kind))
		} else {
			got = p.classify(o.Status, 0)
		}
		if got.String() != o.Outcome {
			t.Errorf("outcomes[%d] status %d kind %q: %s, vector says %s", i, o.Status, o.Kind, got, o.Outcome)
		}
	}

	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			p := c.Policy.overlay()
			if err := p.Validate(); err != nil {
				t.Fatal(err)
			}
			base := time.Unix(1_000_000, 0)
			var now time.Time
			b := newBreaker("svc", p, func() time.Time { return now }, nil)
			permits := map[string]permit{}
			for i, s := range c.Steps {
				now = base.Add(time.Duration(s.At) * time.Millisecond)
				switch s.Op {
				case "acquire":
					pm, ok, wait, known := b.acquire()
					kind := "refused"
					if ok {
						kind = "normal"
						if pm.probe {
							kind = "probe"
						}
						permits[s.As] = pm
					}
					if kind != s.Expect.Permit {
						t.Fatalf("step %d acquire at %d: %s, vector says %s", i, s.At, kind, s.Expect.Permit)
					}
					switch {
					case s.Expect.RetryAfterMs == nil && known:
						t.Fatalf("step %d acquire: a wait of %v is known, the vector has none", i, wait)
					case s.Expect.RetryAfterMs != nil && (!known || wait != time.Duration(*s.Expect.RetryAfterMs)*time.Millisecond):
						t.Fatalf("step %d acquire: wait %v (known %v), vector says %dms", i, wait, known, *s.Expect.RetryAfterMs)
					}
				case "record":
					pm, ok := permits[s.Permit]
					if !ok {
						t.Fatalf("step %d: no permit %q", i, s.Permit)
					}
					var o outcome
					switch s.Outcome {
					case "success":
						o = outcomeSuccess
					case "failure":
						o = outcomeFailure
					case "neutral":
						o = outcomeNeutral
					default:
						t.Fatalf("step %d: outcome %q", i, s.Outcome)
					}
					b.record(pm, o)
				case "reset":
					b.reset()
				default:
					t.Fatalf("step %d: op %q", i, s.Op)
				}
				if got := b.currentState().String(); got != s.Expect.State {
					t.Fatalf("step %d (%s at %d): state %s, vector says %s", i, s.Op, s.At, got, s.Expect.State)
				}
			}
		})
	}
}

func kindOfName(t *testing.T, name string) Kind {
	t.Helper()
	for k := KindConnect; k <= KindCircuitOpen; k++ {
		if k.String() == name {
			return k
		}
	}
	t.Fatalf("no failure kind %q", name)
	return 0
}
