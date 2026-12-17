package sessionapi_test

import (
	"fmt"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/sessionapi"
)

// Declare adds the two session operations (GET /auth/session and POST /auth/logout), their
// components and the security schemes to the OpenAPI document, so an application that serves
// sessions documents them without writing them. The flags say whether bearer tokens and field
// (DPoP) tokens are also accepted.
func ExampleDeclare() {
	app := fw.New("shipping")
	web := httpfw.Declare(app)
	web.Info("shipping", "1")
	sessionapi.Declare(web, true)
	doc, problems := web.OpenAPI()
	fmt.Println(len(problems), strings.Contains(string(doc), "/auth/session"), sessionapi.SessionCookie)
	// Output: 0 true __Host-fw_session
}

// Unavailable binds both operations to a 501 NOT_IMPLEMENTED answer: an honest placeholder for an
// application that documents the endpoints before sessions exist.
func ExampleUnavailable() {
	rt := httpfw.NewRoutes("auth")
	sessionapi.Unavailable(rt)
	_, err := httpfw.Compile([]*httpfw.Routes{rt})
	fmt.Println(err == nil)
}
