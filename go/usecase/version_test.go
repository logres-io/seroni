package usecase_test

import (
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

func TestRequireVersion(t *testing.T) {
	loaded := usecase.LoadedFrom(fw.MustClientID("acme"), 3, "order")

	if err := loaded.RequireVersion(3); err != nil {
		t.Fatalf("matching version failed: %v", err)
	}
	if err := loaded.RequireOptionalVersion(nil); err != nil {
		t.Fatalf("nil optional version failed: %v", err)
	}
	v3 := int64(3)
	if err := loaded.RequireOptionalVersion(&v3); err != nil {
		t.Fatalf("matching optional version failed: %v", err)
	}

	err := loaded.RequireVersion(2)
	ue, ok := usecase.AsError(err)
	if !ok {
		t.Fatalf("expected *usecase.Error, got %T (%v)", err, err)
	}
	if ue.Kind() != usecase.KindConflict || ue.Code() != usecase.StaleAggregateCode.String() {
		t.Fatalf("expected CONFLICT STALE_AGGREGATE, got %s %s", ue.Kind(), ue.Code())
	}
	details := ue.Details()
	if details["expected"] != "2" || details["current"] != "3" {
		t.Fatalf("unexpected details: %v", details)
	}

	v0 := int64(0)
	v1 := int64(1)
	if err := usecase.RequireVersion(nil, false, 0); err != nil {
		t.Fatalf("nil expected on absent record failed: %v", err)
	}
	if err := usecase.RequireVersion(&v0, false, 99); err != nil {
		t.Fatalf("expected 0 on absent record failed: %v", err)
	}
	if err := usecase.RequireVersion(&v1, false, 99); err == nil {
		t.Fatal("expected 1 on absent record should fail")
	} else if ue, ok := usecase.AsError(err); !ok || ue.Details()["current"] != "0" || ue.Details()["expected"] != "1" {
		t.Fatalf("unexpected absent mismatch error: %v", err)
	}
	if err := usecase.RequireVersion(&v3, true, 3); err != nil {
		t.Fatalf("expected 3 on present record failed: %v", err)
	}
	if err := usecase.RequireVersion(&v1, true, 3); err == nil {
		t.Fatal("expected 1 on version-3 record should fail")
	}
}
