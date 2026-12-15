package fw_test

import (
	"database/sql"
	"database/sql/driver"
	"encoding"
	"errors"
	"testing"

	"seroni.logres.io/go/fw"
)

func TestIDTextAndSQLRoundTrip(t *testing.T) {
	t.Parallel()
	check := func(name string, zero, good interface {
		encoding.TextMarshaler
		driver.Valuer
		String() string
	}, target interface {
		encoding.TextUnmarshaler
		sql.Scanner
	}, want string,
	) {
		t.Helper()
		if _, err := zero.MarshalText(); !errors.Is(err, fw.ErrInvalidID) {
			t.Errorf("%s: zero MarshalText = %v, want ErrInvalidID", name, err)
		}
		if _, err := zero.Value(); !errors.Is(err, fw.ErrInvalidID) {
			t.Errorf("%s: zero Value = %v, want ErrInvalidID", name, err)
		}
		text, err := good.MarshalText()
		if err != nil || string(text) != want {
			t.Fatalf("%s: MarshalText = %q, %v", name, text, err)
		}
		if err := target.UnmarshalText(text); err != nil {
			t.Fatalf("%s: UnmarshalText: %v", name, err)
		}
		if err := target.UnmarshalText([]byte("")); !errors.Is(err, fw.ErrInvalidID) {
			t.Errorf("%s: blank UnmarshalText = %v, want ErrInvalidID", name, err)
		}
		val, err := good.Value()
		if err != nil || val != want {
			t.Fatalf("%s: Value = %v, %v", name, val, err)
		}
		if err := target.Scan(want); err != nil {
			t.Fatalf("%s: Scan(string): %v", name, err)
		}
		if err := target.Scan([]byte(want)); err != nil {
			t.Fatalf("%s: Scan([]byte): %v", name, err)
		}
		if err := target.Scan(123); !errors.Is(err, fw.ErrInvalidID) {
			t.Errorf("%s: Scan(int) = %v, want ErrInvalidID", name, err)
		}
	}

	var cid fw.ClientID
	check("ClientID", fw.ClientID{}, fw.MustClientID("acme"), &cid, "acme")
	var pid fw.PrincipalID
	check("PrincipalID", fw.PrincipalID{}, fw.MustPrincipalID("usr_1"), &pid, "usr_1")
	var app fw.ApplicationCode
	check("ApplicationCode", fw.ApplicationCode{}, fw.MustApplicationCode("orders"), &app, "orders")
	var corr fw.CorrelationID
	check("CorrelationID", fw.CorrelationID{}, fw.MustCorrelationID("corr-1"), &corr, "corr-1")
	var caus fw.CausationID
	check("CausationID", fw.CausationID{}, fw.MustCausationID("caus-1"), &caus, "caus-1")
	var exec fw.ExecutionID
	check("ExecutionID", fw.ExecutionID{}, fw.MustExecutionID("exec-1"), &exec, "exec-1")
	var perm fw.Permission
	check("Permission", fw.Permission{}, fw.MustPermission("orders:orders:write"), &perm, "orders:orders:write")
}
