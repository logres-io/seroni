/**
 * Some of an application's typed operations served to agents as tools of the Model Context Protocol
 * (MCP contract, {@code docs/contracts/mcp.md}): {@link io.logres.seroni.mcp.Mcp} and
 * {@link io.logres.seroni.mcp.McpTool}. A tool call runs the operation's own route in
 * process; the endpoint speaks the protocol itself, with no MCP SDK.
 */
@NullMarked
package io.logres.seroni.mcp;

import org.jspecify.annotations.NullMarked;
