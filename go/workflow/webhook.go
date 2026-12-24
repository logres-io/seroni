package workflow

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/internal/dbtx"
)

// SignedWebhookURL holds an HMAC-SHA256 signed POST callback URL for external third-party systems.
// It prints redacted in logs and refuses JSON marshalling so credentials never leak into events,
// logs, or spans. Call [SignedWebhookURL.URL] only when sending the callback address to the
// external partner.
type SignedWebhookURL struct {
	raw string
}

// URL returns the raw signed callback URL. Never log it or write it into an event or span.
func (s SignedWebhookURL) URL() string { return s.raw }

// String redacts the URL for fmt and slog.
func (SignedWebhookURL) String() string { return "[signed workflow webhook url]" }

// MarshalJSON refuses accidental JSON serialization.
func (SignedWebhookURL) MarshalJSON() ([]byte, error) {
	return nil, errors.New("workflow: SignedWebhookURL must not be marshalled to JSON")
}

type webhookClaims struct {
	Client string `json:"c"`
	Token  string `json:"t"`
	Exp    int64  `json:"e"`
}

// WebhookURL mints a signed POST callback URL for an external third party to resume token within
// cx.Client(). Requires the module to be built with [WithWebhooks]. Never use for human approvals
// (use authenticated typed operations instead).
func (w *Workflows) WebhookURL(cx fw.Context, token string, expiresIn time.Duration) (SignedWebhookURL, error) {
	if !w.webhooksOn {
		return SignedWebhookURL{}, errors.New("workflow: WebhookURL requires workflow.WithWebhooks")
	}
	if cx.IsZero() {
		return SignedWebhookURL{}, fw.ErrZeroContext
	}
	token = strings.TrimSpace(token)
	if token == "" || len(token) > 255 {
		return SignedWebhookURL{}, errors.New("workflow: webhook token must be 1 to 255 characters")
	}
	if expiresIn <= 0 || expiresIn > 90*24*time.Hour {
		return SignedWebhookURL{}, errors.New("workflow: webhook expiry must be between 1s and 90 days")
	}
	claims := webhookClaims{
		Client: cx.Client().String(),
		Token:  token,
		Exp:    w.clock.Now().Add(expiresIn).Unix(),
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return SignedWebhookURL{}, err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	sig := base64.RawURLEncoding.EncodeToString(w.signWebhook(payload))
	base := strings.TrimRight(w.webhookBaseURL, "/")
	return SignedWebhookURL{raw: fmt.Sprintf("%s%s/%s.%s", base, w.webhookPrefix, payload, sig)}, nil
}

func (w *Workflows) signWebhook(payload string) []byte {
	mac := hmac.New(sha256.New, w.webhookKey)
	_, _ = mac.Write([]byte(payload))
	return mac.Sum(nil)
}

func (w *Workflows) verifyWebhook(signed string) (webhookClaims, error) {
	payload, sigB64, ok := strings.Cut(signed, ".")
	if !ok || payload == "" || sigB64 == "" {
		return webhookClaims{}, errors.New("malformed signature")
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil {
		return webhookClaims{}, errors.New("malformed signature")
	}
	expected := w.signWebhook(payload)
	if !hmac.Equal(sig, expected) {
		return webhookClaims{}, errors.New("invalid signature")
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return webhookClaims{}, errors.New("malformed claims")
	}
	var claims webhookClaims
	if err := json.Unmarshal(raw, &claims); err != nil {
		return webhookClaims{}, errors.New("malformed claims")
	}
	if w.clock.Now().Unix() > claims.Exp {
		return webhookClaims{}, errors.New("expired webhook url")
	}
	return claims, nil
}

var webhookPrincipal = fw.MustPrincipalID("svc_workflow_webhook")

func (w *Workflows) buildWebhookRoutes() *httpfw.Routes {
	rt := httpfw.NewRoutes(ModuleID + "-webhooks")
	rt.Handle("POST "+w.webhookPrefix+"/{signed}", w.webhookLimit(w.serveWebhook))
	return rt
}

func (w *Workflows) serveWebhook(rw http.ResponseWriter, r *http.Request) error {
	rw.Header().Set("Cache-Control", "no-store")
	claims, err := w.verifyWebhook(r.PathValue("signed"))
	if err != nil {
		rw.WriteHeader(http.StatusForbidden)
		return nil
	}
	client, err := fw.ParseClientID(claims.Client)
	if err != nil {
		rw.WriteHeader(http.StatusForbidden)
		return nil
	}

	limit := int64(w.maxPayload) + 1
	body, err := io.ReadAll(io.LimitReader(r.Body, limit))
	if err != nil {
		rw.WriteHeader(http.StatusBadRequest)
		return nil
	}
	if len(body) > w.maxPayload {
		rw.WriteHeader(http.StatusRequestEntityTooLarge)
		return nil
	}
	if len(body) == 0 {
		body = []byte("{}")
	}
	val := jsontext.Value(body)
	if !val.IsValid() {
		rw.WriteHeader(http.StatusBadRequest)
		return nil
	}

	delivered, err := w.deliverWebhookSignal(r.Context(), client, claims.Token, val)
	if err != nil {
		return err
	}
	if !delivered {
		rw.WriteHeader(http.StatusNotFound)
		return nil
	}
	rw.WriteHeader(http.StatusAccepted)
	return nil
}

func (w *Workflows) deliverWebhookSignal(ctx context.Context, client fw.ClientID, token string, val jsontext.Value) (bool, error) {
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	cx := fw.ServiceContextFor(client, webhookPrincipal)
	delivered, err := w.deliverSignalInTx(ctx, dbtx.New(tx), cx, client, "", token, val)
	if err != nil || !delivered {
		return delivered, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}
