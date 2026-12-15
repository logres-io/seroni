package sampleitem

import "seroni.logres.io/go/fw"

// The permissions, in the platform's form {application}:{context}:{aggregate}:{action}. Every
// operation and page names the one it needs, the use cases check it again (a use case also runs
// from a receiver, which holds none), and the roles in package app grant them.
var (
	// Read lets a caller list and read the client's sample items.
	Read = fw.MustPermission("sample-app:sample-domain:sample-item:read")
	// Manage lets a caller open and close sample items.
	Manage = fw.MustPermission("sample-app:sample-domain:sample-item:manage")
	// AdminView lets a caller open the sample items section of the admin area.
	AdminView = fw.MustPermission("sample-app:admin:sample-items:view")
)
