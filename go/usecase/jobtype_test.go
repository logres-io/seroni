package usecase_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// Declared job types (write-path contract section 7b, owner ruling 2026-12-18).

type invoiceExport struct {
	InvoiceID string `json:"invoiceId"`
	Amounts   []int  `json:"amounts"`
}

func TestAJobTypeCodeIsCheckedWhereItIsDeclared(t *testing.T) {
	t.Parallel()
	for _, code := range []string{
		"", "orders", "orders:", ":export", "Orders:billing:export", "1orders:export", "orders_x:export",
		"orders:billing:*", "*", "orders:*", "orders::export", "orders:billing:", "orders:bill ing",
		"orders:billing:export\n", "orders:billing/export", "orders:faktura:export-ü",
		"orders:" + strings.Repeat("x", 249),
	} {
		_, err := usecase.NewJobType[invoiceExport](code)
		if !errors.Is(err, usecase.ErrInvalidJobType) {
			t.Errorf("%q: got %v, want ErrInvalidJobType", code, err)
		}
	}
	for _, code := range []string{
		"orders:export", "orders:billing:export", "orders:Billing.v2_x-y:export", "a:b",
		"orders:" + strings.Repeat("x", 248), // 255 characters
	} {
		jt, err := usecase.NewJobType[invoiceExport](code)
		if err != nil || jt.Code() != code || jt.IsZero() {
			t.Errorf("%q: %v %q", code, err, jt.Code())
		}
	}
}

func TestMustJobTypePanicsOnARefusedCode(t *testing.T) {
	t.Parallel()
	defer func() {
		err, _ := recover().(error)
		if !errors.Is(err, usecase.ErrInvalidJobType) {
			t.Fatalf("recovered %v", err)
		}
	}()
	usecase.MustJobType[invoiceExport]("orders:billing:*")
	t.Fatal("no panic")
}

// The row a job type writes is the one the string builder writes for the same code and payload:
// the job value and its batch item are identical, option for option.
func TestAJobTypesJobIsTheStringBuildersJob(t *testing.T) {
	t.Parallel()
	export := usecase.MustJobType[invoiceExport]("shop:billing:export-invoice")
	payload := invoiceExport{InvoiceID: "inv_9", Amounts: []int{1, 2}}
	due := time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)
	cx := fw.ContextFor(fw.MustClientID("acme"))
	for name, opts := range map[string][]usecase.JobOption{
		"no options": nil,
		"every option": {
			usecase.JobID("0ABCDEFGHJKMT"), usecase.KindOf(usecase.JobKindEvent), usecase.Source("shop:billing"),
			usecase.Subject("billing.invoice.inv_9"), usecase.DataOnly(true), usecase.ExternalID("ext-1"),
			usecase.EventID("0ABCDEFGHJKMR"), usecase.SubscriptionID("sub_1"), usecase.ServiceAccountID("sa_1"),
			usecase.DispatchPoolCode("exports"), usecase.MessageGroup("invoice:inv_9"),
			usecase.Mode(usecase.JobModeBlockOnError), usecase.Sequence(2), usecase.TimeoutSeconds(15),
			usecase.MaxRetries(4), usecase.Metadata("tenant", "acme"), usecase.Metadata("attempt", "1"),
			usecase.Queue(usecase.JobQueueHighPriority), usecase.Descriptor("export one invoice"),
			usecase.ConnectionCode("billing"), usecase.IdempotencyKey("export:inv_9"),
			usecase.ScheduledFor(due), usecase.ExpiresAt(due.Add(time.Hour)),
		},
	} {
		typed, err := export.Job("https://billing.example.com/export", payload, opts...)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		plain, err := usecase.NewDispatchJob("shop:billing:export-invoice", "https://billing.example.com/export",
			append([]usecase.JobOption{usecase.JSONPayload(payload)}, opts...)...)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if !reflect.DeepEqual(typed, plain) {
			t.Errorf("%s: the job differs\n typed %+v\n plain %+v", name, typed, plain)
		}
		if got, want := usecase.DispatchJobPayload(cx, "job-1", typed), usecase.DispatchJobPayload(cx, "job-1", plain); got != want {
			t.Errorf("%s: the batch item differs\n typed %s\n plain %s", name, got, want)
		}
	}
}

func TestAJobTypeRefusesAPayloadOption(t *testing.T) {
	t.Parallel()
	export := usecase.MustJobType[invoiceExport]("shop:billing:export-invoice")
	for _, opt := range []usecase.JobOption{
		usecase.JSONPayload(map[string]string{"invoiceId": "inv_9"}), usecase.TextPayload("hello", "text/plain"),
	} {
		_, err := export.Job("https://billing.example.com/export", invoiceExport{InvoiceID: "inv_9"}, opt)
		if err == nil || !strings.Contains(err.Error(), "JSONPayload and TextPayload cannot be given to Job") {
			t.Errorf("got %v", err)
		}
	}
}

// The options are checked as the string builder checks them, with the same words.
func TestAJobTypesOptionsAreCheckedAsTheStringBuildersAre(t *testing.T) {
	t.Parallel()
	export := usecase.MustJobType[invoiceExport]("shop:billing:export-invoice")
	for _, c := range []struct {
		target string
		opts   []usecase.JobOption
	}{
		{"ftp://billing.example.com/export", nil},
		{"https://billing.example.com/export", []usecase.JobOption{usecase.Sequence(0)}},
		{"https://billing.example.com/export", []usecase.JobOption{usecase.JobID("not an id")}},
	} {
		_, typed := export.Job(c.target, invoiceExport{}, c.opts...)
		_, plain := usecase.NewDispatchJob(export.Code(), c.target, c.opts...)
		if typed == nil || plain == nil || typed.Error() != plain.Error() {
			t.Errorf("%s %d options: typed %v, plain %v", c.target, len(c.opts), typed, plain)
		}
	}
	// a payload that does not encode is the string builder's error too
	broken := usecase.MustJobType[chan int]("shop:billing:broken")
	_, typed := broken.Job("https://billing.example.com/export", make(chan int))
	_, plain := usecase.NewDispatchJob(broken.Code(), "https://billing.example.com/export", usecase.JSONPayload(make(chan int)))
	if typed == nil || plain == nil || typed.Error() != plain.Error() {
		t.Errorf("unencodable payload: typed %v, plain %v", typed, plain)
	}
}

func TestTheZeroJobTypeMakesNoJob(t *testing.T) {
	t.Parallel()
	var zero usecase.JobType[invoiceExport]
	if !zero.IsZero() || zero.Code() != "" {
		t.Fatalf("zero %q", zero.Code())
	}
	if _, err := zero.Job("https://billing.example.com/export", invoiceExport{}); !errors.Is(err, usecase.ErrZeroJobType) {
		t.Fatalf("got %v", err)
	}
}

func TestAJobTypeNamesItsPayloadType(t *testing.T) {
	t.Parallel()
	list := []usecase.AnyJobType{
		usecase.MustJobType[invoiceExport]("shop:billing:export-invoice"),
		usecase.MustJobType[*invoiceExport]("shop:billing:export-pointer"),
	}
	for i, want := range []string{"usecase_test.invoiceExport", "*usecase_test.invoiceExport"} {
		if got := list[i].PayloadType(); got != want {
			t.Errorf("%s: %q, want %q", list[i].Code(), got, want)
		}
	}
}
