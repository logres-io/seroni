/**
 * Long-running operations (long-running operations contract): work a caller waits minutes for (an
 * export, an import, a bulk change) as a <em>run</em>. A kind is declared once ({@link
 * io.logres.seroni.longrun.Kind}) with a step function ({@link
 * io.logres.seroni.longrun.LongRuns#handle}); a use case starts a run with one plan step
 * ({@link io.logres.seroni.longrun.LongRuns#start}); the run's own dispatch jobs, delivered
 * to the named dispatch endpoint {@code long-runs}, work it in bounded steps, each in its own
 * transaction with its checkpoint; a durable timer ends it at its time limit; callers read, list and
 * cancel it through the module's routes.
 *
 * <p>The receiving half, which tells the module where the platform delivers the jobs and registers
 * the endpoint's handler, is {@code LongRunReceiverModule} in {@code seroni-logres}. Without
 * the platform, in {@code local} and {@code test} only, the module delivers the jobs itself ({@link
 * io.logres.seroni.longrun.LongRunModule.Builder#localDelivery()}); a test decides what is
 * delivered and when with {@link io.logres.seroni.longrun.LongRunTestPlatform}.
 *
 * <p>The table {@code fw_long_runs} and its migration are shared byte for byte with the Go framework
 * ({@code go/longrun}), so the two run the same records.
 */
@NullMarked
package io.logres.seroni.longrun;

import org.jspecify.annotations.NullMarked;
