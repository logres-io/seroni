package a

import (
	"context"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/usecase"
)

type goodCmd struct {
	Customer string
	Note     string        `audit:"omit"`
	APIKey   config.Secret `audit:"omit"`
	Email    protect.Value `audit:"omit"`
}

func (c goodCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("customer", c.Customer)}
}

type goodDelegateCmd goodCmd

func (c goodDelegateCmd) AuditData() []usecase.AuditField {
	return goodCmd(c).AuditData()
}

type goodNoAuditCmd struct {
	usecase.NoAuditData
	ID string
}

type goodUseCase struct{}

func (goodUseCase) Execute(_ context.Context, _ fw.Context, _ usecase.Authorized[goodCmd], _ database.Conn) (*usecase.Plan[event.Event], error) {
	return nil, nil
}

type goodNoAuditUseCase struct{}

func (goodNoAuditUseCase) Execute(_ context.Context, _ fw.Context, _ usecase.Authorized[goodNoAuditCmd], _ database.Conn) (*usecase.Plan[event.Event], error) {
	return nil, nil
}

type missingFieldCmd struct {
	Customer string
	Discount int // want `command missingFieldCmd field Discount is neither referenced in AuditData\(\) nor tagged`
}

func (c missingFieldCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("customer", c.Customer)}
}

type omittedButUsedCmd struct {
	Customer string `audit:"omit"`
}

func (c omittedButUsedCmd) AuditData() []usecase.AuditField { // want `command omittedButUsedCmd field Customer is tagged .* but referenced in AuditData\(\)`
	return []usecase.AuditField{usecase.Field("customer", c.Customer)}
}

type badTagCmd struct {
	Customer string `audit:"skip"` // want `unknown audit tag "skip"`
}

func (c badTagCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("customer", c.Customer)}
}

type leakedSecretCmd struct {
	Customer string
	Token    config.Secret // want `sensitive field Token on leakedSecretCmd must be tagged`
}

func (c leakedSecretCmd) AuditData() []usecase.AuditField { // want `AuditData\(\) on leakedSecretCmd must not reference sensitive field Token`
	return []usecase.AuditField{
		usecase.Field("customer", c.Customer),
		usecase.Field("token", c.Token.Reveal()),
	}
}

type unannotatedCmd struct {
	ID string
}

type badUseCase struct{}

func (badUseCase) Execute(_ context.Context, _ fw.Context, _ usecase.Authorized[unannotatedCmd], _ database.Conn) (*usecase.Plan[event.Event], error) { // want `use case command unannotatedCmd neither implements usecase\.AuditData nor embeds usecase\.NoAuditData`
	return nil, nil
}

type conflictCmd struct {
	usecase.NoAuditData
	ID string
}

func (c conflictCmd) AuditData() []usecase.AuditField { // want `command conflictCmd embeds usecase\.NoAuditData and also implements AuditData\(\)`
	return []usecase.AuditField{usecase.Field("id", c.ID)}
}
