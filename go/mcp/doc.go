// Package mcp serves some of an application's typed operations as tools of the Model Context
// Protocol (MCP contract, docs/contracts/mcp.md), so that an agent can list and call them.
//
// A tool is a typed operation the application already has, named as a tool in code. A tool call
// runs the operation's own route: the same permission check, validation, route middleware, handler,
// use case and audit row as the HTTP call. The tool's schema is the operation's, taken from the
// OpenAPI document. The agent signs in through the platform; the endpoint accepts only a bearer
// token issued for it (RFC 8707: its aud is the canonical mcp.public-url, [CanonicalResource]) and
// gives no tool to a caller without the tool's permission. With the platform, pass the declaration
// to logres.WithMCP so that the sync declares the endpoint as the application's resource.
//
//	agents := mcp.Declare(app, web)                    // declaring: mcp.* settings, the mcp-tools command
//	agents.Tools(
//		mcp.ToolFor(ListOrdersOp, "list_orders", "List the client's orders."),
//		mcp.ToolFor(PlaceOrderOp, "place_order", "Place a new order for a customer.").Writes(),
//	)
//	...
//	limit, err := ratelimit.Middleware(limiter, ratelimit.Principal())   // in build
//	routes, err := agents.Build(b, mcp.Options{Limit: limit})
//	srv, err := httpfw.NewServer(b, web, append(tables, routes), httpfw.WithResolver(resolver))
//
// The endpoint is off unless mcp.enabled is true. It keeps no state between requests and serves the
// protocol revisions 2026-07-28, 2025-11-25, 2025-06-18 and 2025-03-26 on the standard library.
package mcp
