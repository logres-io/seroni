package sampleitem

import (
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/usecase"
)

// TitleMax is the longest title, in characters; the table's CHECK says the same.
const TitleMax = 200

// OpenBody is what a caller sends to open a sample item, from the JSON operation and the page's
// form alike.
type OpenBody struct {
	Title string `json:"title"`
}

// OpenRules check an OpenBody: each failure names its field. The operation answers them as a 400,
// the page shows each one next to its field, and the OpenAPI document states them.
var OpenRules = validate.Of(
	validate.FieldOf(func(b *OpenBody) *string { return &b.Title }, validate.NotBlank(), validate.MaxLength(TitleMax)))

// OpenCmd opens a sample item.
type OpenCmd struct {
	Title string
}

// AuditData records the title in the audit row.
func (c OpenCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("title", c.Title)}
}

// CloseCmd closes a sample item.
type CloseCmd struct {
	ID string
}

// AuditData records the sample item.
func (c CloseCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("id", c.ID)}
}

// FlagCmd marks a sample item that is still open when its review is due; the review timer's
// receiver runs it.
type FlagCmd struct {
	ID string
}

// AuditData records the sample item.
func (c FlagCmd) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("id", c.ID)}
}
