package protect_test

import (
	"bytes"
	"encoding/json/v2"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"seroni.logres.io/go/protect"
)

const plaintext = "8001015009087-PLAINTEXT"

// customer is how an application holds a protected value: in a struct of its own.
type customer struct {
	ID             string
	IdentityNumber protect.Value
}

// record holds the value in a field fmt cannot call a method on: it prints the struct's own
// content, which is why a Value holds a pointer.
type record struct {
	id     string
	number protect.Value
}

func TestAValueNeverPrints(t *testing.T) {
	t.Parallel()
	v := protect.NewValue(plaintext)
	c := customer{ID: "cus_1", IdentityNumber: v}
	hidden := record{id: "cus_1", number: v}
	if hidden.id == "" || hidden.number.Reveal() != plaintext {
		t.Fatal("the record lost its value")
	}
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%X", "%d", "%T", "%p", "%10s", "%-30v", "%U", "%c"} {
		for _, arg := range []any{v, &v, c, &c, hidden, &hidden, []protect.Value{v}, map[string]protect.Value{"k": v}, [1]protect.Value{v}} {
			got := fmt.Sprintf(verb, arg)
			if strings.Contains(got, plaintext) || strings.Contains(got, fmt.Sprintf("%x", plaintext)) || strings.Contains(got, fmt.Sprintf("%X", plaintext)) {
				t.Errorf("%s of %T prints the plaintext: %s", verb, arg, got)
			}
		}
	}
	if got := fmt.Sprint(v); got != "Protected[****]" {
		t.Errorf("Sprint: %s", got)
	}
	if got := fmt.Sprintf("%+v", c); got != "{ID:cus_1 IdentityNumber:Protected[****]}" {
		t.Errorf("in a struct: %s", got)
	}
	if got := v.String() + v.GoString(); strings.Contains(got, plaintext) {
		t.Errorf("String or GoString: %s", got)
	}
	if got := fmt.Errorf("customer %v could not be saved", v).Error(); strings.Contains(got, plaintext) {
		t.Errorf("in an error: %s", got)
	}
	// the one named call
	if v.Reveal() != plaintext {
		t.Error("Reveal does not return the plaintext")
	}
	var zero protect.Value
	if zero.Reveal() != "" || zero.String() != "Protected[****]" {
		t.Error("the zero Value")
	}
}

func TestAValueNeverReachesALogLine(t *testing.T) {
	t.Parallel()
	v := protect.NewValue(plaintext)
	c := customer{ID: "cus_1", IdentityNumber: v}
	hidden := record{id: "cus_1", number: v}
	for name, handler := range map[string]func(*bytes.Buffer) slog.Handler{
		"text": func(b *bytes.Buffer) slog.Handler { return slog.NewTextHandler(b, nil) },
		"json": func(b *bytes.Buffer) slog.Handler { return slog.NewJSONHandler(b, nil) },
	} {
		var out bytes.Buffer
		log := slog.New(handler(&out))
		log.InfoContext(t.Context(), "saved", "value", v, "pointer", &v, "customer", c, "record", hidden, "list", []protect.Value{v},
			slog.Group("group", slog.Any("value", v)), slog.String("formatted", fmt.Sprint(v)))
		log.With("value", v).ErrorContext(t.Context(), "failed", "error", fmt.Errorf("for %v", v))
		if strings.Contains(out.String(), plaintext) {
			t.Errorf("%s handler logged the plaintext: %s", name, out.String())
		}
		if !strings.Contains(out.String(), "Protected[****]") {
			t.Errorf("%s handler did not log the redaction mark: %s", name, out.String())
		}
	}
}

func TestAValueRefusesToBeSerialised(t *testing.T) {
	t.Parallel()
	v := protect.NewValue(plaintext)
	for name, arg := range map[string]any{
		"the value": v, "a pointer": &v, "a struct": customer{ID: "cus_1", IdentityNumber: v},
		"a list": []protect.Value{v}, "a map": map[string]protect.Value{"k": v}, "a map key": map[protect.Value]string{v: "k"},
	} {
		out, err := json.Marshal(arg)
		if err == nil {
			t.Errorf("%s was serialised: %s", name, out)
		}
		if strings.Contains(string(out), plaintext) || (err != nil && strings.Contains(err.Error(), plaintext)) {
			t.Errorf("%s: the plaintext is in the output or the error", name)
		}
	}
	if _, err := v.MarshalText(); err == nil {
		t.Error("MarshalText succeeded")
	}
	if _, err := v.MarshalJSON(); err == nil || !strings.Contains(err.Error(), "Reveal") {
		t.Errorf("MarshalJSON: %v", err)
	}
	// a response type holds a plain string the handler filled with Reveal, after the permission check
	type customerView struct {
		ID             string `json:"id"`
		IdentityNumber string `json:"identityNumber"`
	}
	out, err := json.Marshal(customerView{ID: "cus_1", IdentityNumber: v.Reveal()})
	if err != nil || !strings.Contains(string(out), plaintext) {
		t.Errorf("the view: %s %v", out, err)
	}
}

func TestValuesCompareByContent(t *testing.T) {
	t.Parallel()
	a, b := protect.NewValue(plaintext), protect.NewValue(plaintext)
	if !a.Equal(b) || !b.Equal(a) {
		t.Error("equal values differ")
	}
	for _, other := range []string{"", plaintext + "x", plaintext[1:], strings.ToLower(plaintext)} {
		if a.Equal(protect.NewValue(other)) {
			t.Errorf("%q equals the value", other)
		}
	}
	var zero protect.Value
	if !zero.Equal(protect.NewValue("")) {
		t.Error("the zero Value is not the empty value")
	}
}
