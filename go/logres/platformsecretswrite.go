package logres

import (
	"context"
	"encoding/json/v2"
	"errors"
	"log/slog"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/secrets"
)

// SetConfigSecret stores a secret property, replacing whatever is there: PUT
// /api/config/{application}/{section}/{property}?clientId= with the value and valueType SECRET, as
// this application's service account (platform-config contract section 2). clientID is the
// platform's client id or the client's identifier, "" for the global value. The platform has no
// "create only if absent" yet: a caller that must not overwrite takes a lock and reveals first, as
// the data-protection module does. A failure is a *PlatformError ([KindNotFound] with code
// Client_NOT_FOUND for a client the platform does not know, [KindRejected], [KindForbidden]); the
// value is in no error. A disabled client fails with [ErrDisabled].
func (c *PlatformClient) SetConfigSecret(ctx context.Context, section, property, clientID string, value config.Secret) error {
	h, err := c.admin()
	if err != nil {
		return err
	}
	path := "/api/config/" + pathSegment(c.app.String()) + "/" + pathSegment(section) + "/" + pathSegment(property)
	body := struct {
		Value     string `json:"value"`
		ValueType string `json:"valueType"`
	}{Value: value.Reveal(), ValueType: "SECRET"}
	raw, err := h.call(ctx, "PUT", path, query{}.add("clientId", clientID), body)
	if err != nil {
		return err
	}
	// the answer masks the value; it names the stored client id, which the cache keys by
	var answer struct {
		ClientID *string `json:"clientId"`
	}
	if json.Unmarshal(raw, &answer) == nil && answer.ClientID != nil {
		c.aliases.learn(clientID, *answer.ClientID)
	}
	return nil
}

// Put implements [secrets.Writer]: the secret is set as a SECRET property of the store's section at
// the client's scope, replacing whatever is there. A failure is a *secrets.StoreError that names the
// store, client and secret, never the value.
func (s *platformSecretStore) Put(ctx context.Context, client fw.ClientID, name string, value config.Secret) error {
	if !platformClient.MatchString(client.String()) {
		return s.failure("was not stored: the client must be the platform's client id (clt_...) or its identifier", client, name)
	}
	err := s.platform.SetConfigSecret(ctx, s.section, name, client.String(), value)
	if err == nil {
		s.log.DebugContext(ctx, "secret store: stored a secret", slog.String("store", s.instance), slog.String("secret", name), slog.String("client", client.String()))
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	pe, ok := errors.AsType[*PlatformError](err)
	if !ok {
		return s.failure("could not be stored", client, name)
	}
	if pe.Kind() == KindForbidden {
		return s.failure("was not stored: application '"+s.platform.app.String()+"' is not authorised to set it", client, name)
	}
	// the cause is dropped, as for a read: only the platform's status and code are kept
	return s.failure("could not be stored: "+pe.Error(), client, name)
}

var _ secrets.Writer = (*platformSecretStore)(nil)
