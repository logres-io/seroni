/**
 * Explicit state-machine durable workflows ({@code docs/contracts/workflows.md}).
 *
 * <p>A workflow is declared as a finite state machine ({@link WorkflowKind} + {@link WorkflowSpec})
 * with three state kinds: transactional states ({@code txState}), external side-effect states
 * ({@code externalState}), and multi-event/timeout wait states ({@code waitState}). Graphs are
 * validated at registration and emit deterministic Mermaid {@code stateDiagram-v2} diagrams.
 *
 * <p>Runs execute in standard FlowCatalyst services via {@link Workflows} (transactional outbox +
 * named dispatch endpoint {@code workflows}) and can also run standalone inside a JVM Function via
 * {@link WorkflowRuntime} (using the function host's {@code DataSource}, {@code InstantSource},
 * dispatcher, and event publisher with zero background threads).
 */
@NullMarked
package io.logres.seroni.workflow;

import org.jspecify.annotations.NullMarked;
