/**
 * Explicit state-machine durable workflows ({@code docs/contracts/workflows.md}).
 *
 * <p>A workflow is declared as a finite state machine ({@link WorkflowKind} + {@link WorkflowSpec})
 * with three state kinds: transactional states ({@code txState}), external side-effect states
 * ({@code externalState}), and multi-event/timeout wait states ({@code waitState}). Graphs are
 * validated at registration and emit deterministic Mermaid {@code stateDiagram-v2} diagrams.
 *
 * <p>A wait token belongs to its wait: the run holds it while it waits (from the start, if the
 * token was {@linkplain WorkflowOptions.StartOptions#claim claimed}), and when the wait ends — a
 * signal taken, or its timeout — the token is released and any other signal stored for it is
 * discarded, so a stale or repeated decision never answers a later wait. A wait declared with
 * {@link WaitSpec#keepTokens()} keeps its tokens until the run ends instead, for a question that
 * comes back in a loop. The run's end releases every token.
 *
 * <p>Runs execute in standard FlowCatalyst services via {@link Workflows} (transactional outbox +
 * named dispatch endpoint {@code workflows}) and can also run standalone inside a JVM Function via
 * {@link WorkflowRuntime} (using the function host's {@code DataSource}, {@code InstantSource},
 * dispatcher, and event publisher with zero background threads).
 */
@NullMarked
package io.logres.seroni.workflow;

import org.jspecify.annotations.NullMarked;
