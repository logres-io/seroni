package logres

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/trace"
)

// The platform's metering endpoints (the platform's metering specification, sections 2 and 5.2).
const (
	usageCheckPath = "/api/usage/check"
	// meteringService names the platform on a check's span, as a registered HTTP client's name does.
	meteringService = "flowcatalyst"
)

// Metering is the platform's half of metering as the metering module uses it (metering contract
// sections 2 and 5): give the result to metering.Build with metering.WithPlatform. It answers the
// application's code on the platform, whether the module is enabled, and the quota check
// (POST /api/usage/check, with the service account's token, one CLIENT span per request).
//
// It also adds the declared meters to the definitions the sync sends, as the category
// [CategoryMeters] (POST /api/applications/{app}/meters/sync, after the feature flags). Call it in
// the build function, after [Build] and before the application starts.
func Metering(p *Platform, d *metering.Declared) metering.Platform {
	p.meters = d
	return meteringPlatform{p: p}
}

type meteringPlatform struct{ p *Platform }

func (m meteringPlatform) Application() string { return m.p.client.app.String() }

func (m meteringPlatform) Enabled() bool { return m.p.client.Enabled() }

type checkBody struct {
	Meter      string `json:"meter"`
	Quantity   int64  `json:"quantity"`
	ClientCode string `json:"clientCode"`
}

type checkAnswer struct {
	Outcome      string `json:"outcome"`
	Remaining    *int64 `json:"remaining"`
	Quota        int64  `json:"quota"`
	Used         int64  `json:"used"`
	Window       string `json:"window"`
	WindowEndsAt string `json:"windowEndsAt"`
}

// Check asks the platform. A 4xx answer (the meter is not synced or not the application's, the
// client is not served) is a *metering.RefusedError; any other failure is returned as it is, and
// the check is unavailable.
func (m meteringPlatform) Check(ctx context.Context, q metering.Question) (metering.Reply, error) {
	h, err := m.p.client.admin()
	if err != nil {
		return metering.Reply{}, err
	}
	host := ""
	if u, perr := url.Parse(h.base); perr == nil {
		host = u.Host
	}
	ctx, span := trace.StartKind(ctx, trace.Client, "POST "+meteringService,
		trace.String("http.request.method", "POST"), trace.String("server.address", host),
		trace.String("fw.http.service", meteringService), trace.String("fw.http.path", usageCheckPath), trace.Int("fw.http.attempt", 1))
	defer span.End()
	headers := http.Header{}
	carried := span.Context()
	carried.State = trace.StateWithoutWrittenAt(carried.State)
	trace.Inject(headers, carried)
	extra := map[string]string{}
	for k := range headers {
		extra[k] = headers.Get(k)
	}
	raw, err := h.callHeaders(ctx, "POST", usageCheckPath, nil, extra, checkBody{Meter: q.Meter, Quantity: q.Quantity, ClientCode: q.ClientCode})
	if err != nil {
		if pe, ok := errors.AsType[*PlatformError](err); ok && pe.status >= 400 && pe.status < 500 {
			span.SetAttr(trace.Int("http.response.status_code", int64(pe.status)))
			span.FailWith("answered "+fmt.Sprint(pe.status), pe)
			return metering.Reply{}, &metering.RefusedError{Status: pe.status, Code: pe.code}
		}
		span.Fail(err)
		return metering.Reply{}, err
	}
	span.SetAttr(trace.Int("http.response.status_code", http.StatusOK))
	reply, err := parseCheck(raw)
	if err != nil {
		span.Fail(err)
		return metering.Reply{}, err
	}
	return reply, nil
}

func parseCheck(raw []byte) (metering.Reply, error) {
	var a checkAnswer
	if err := json.Unmarshal(raw, &a); err != nil {
		return metering.Reply{}, &PlatformError{msg: "the platform's answer to the usage check cannot be read", cause: err}
	}
	var ends time.Time
	if a.WindowEndsAt != "" {
		t, err := time.Parse(time.RFC3339Nano, a.WindowEndsAt)
		if err != nil {
			return metering.Reply{}, &PlatformError{msg: "the platform's answer to the usage check has a malformed windowEndsAt", cause: err}
		}
		ends = t
	}
	r := metering.Reply{Window: metering.Window(a.Window), WindowEndsAt: ends}
	switch a.Outcome {
	case "ALLOWED":
		if a.Remaining != nil {
			r.Limited, r.Remaining = true, *a.Remaining
		}
	case "EXCEEDED":
		r.Exceeded, r.Quota, r.Used = true, a.Quota, a.Used
	default:
		return metering.Reply{}, &PlatformError{msg: "the platform's answer to the usage check has the unknown outcome '" + clean(a.Outcome, 40) + "'"}
	}
	if (r.Exceeded || r.Limited) && (r.Window == "" || ends.IsZero()) {
		return metering.Reply{}, &PlatformError{msg: "the platform's answer to the usage check names no window"}
	}
	return r, nil
}

// meterSyncBody is POST /api/applications/{app}/meters/sync's body.
type meterSyncBody struct {
	Meters []meterSyncItem `json:"meters"`
}

type meterSyncItem struct {
	Code        string `json:"code"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Unit        string `json:"unit"`
}

type meterSyncAnswer struct {
	Created     int      `json:"created"`
	Updated     int      `json:"updated"`
	Deleted     int      `json:"deleted"`
	SyncedCodes []string `json:"syncedCodes"`
}

// syncMeters sends the declared meters to POST /api/applications/{app}/meters/sync as
// [CategoryMeters]. The payload is the set: the platform retires a meter of the application that
// is not listed (never deletes it) and refuses a changed unit (409 METER_UNIT_CHANGED). With no
// meter declared nothing is sent, so that an empty list never retires every meter. A dry run
// reports the codes it would send and makes no request.
func (p *Platform) syncMeters(ctx context.Context, mode SyncMode) CategoryResult {
	defs := p.meters.Definitions()
	if len(defs) == 0 {
		return CategoryResult{Category: CategoryMeters, Outcome: OutcomeSkipped}
	}
	body := meterSyncBody{Meters: make([]meterSyncItem, len(defs))}
	codes := make([]string, len(defs))
	for i, d := range defs {
		body.Meters[i] = meterSyncItem{Code: d.Code, Name: d.Name, Description: d.Description, Unit: d.Unit}
		codes[i] = d.Code
	}
	res := CategoryResult{Category: CategoryMeters, Sent: len(codes), Codes: codes}
	if mode == SyncDryRun {
		res.Outcome = OutcomeWouldSync
		return res
	}
	h, err := p.client.admin()
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, err.Error()
		return res
	}
	raw, err := h.call(ctx, "POST", p.client.appPath()+"/meters/sync", nil, body)
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, err.Error()
		return res
	}
	var out meterSyncAnswer
	if err := json.Unmarshal(raw, &out); err != nil {
		res.Outcome, res.Message = OutcomeFailed, fmt.Sprintf("the platform's answer to the meter sync cannot be read: %v", err)
		return res
	}
	res.Outcome = OutcomeSynced
	res.Created, res.Updated, res.Deleted = out.Created, out.Updated, out.Deleted
	if len(out.SyncedCodes) > 0 {
		res.Codes = out.SyncedCodes
	}
	return res
}
