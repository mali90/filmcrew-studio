// Decides whose a job-manager event is. The manager is ONE queue for every child the server spawns,
// but two services own those children: the run service (runs, renders, voice mints) and the cast
// service (image batches and profile drafts for the cast creator). Job ids keep them apart:
//   '*'                      queue snapshots            -> the run service, exactly as before
//   'cast:<draftId>/<job>'   image batch / profile job  -> the cast service
//   anything else            run ids, voice-<name> ids  -> the run service, exactly as before
// A ':' can never appear in a run id (lib/paths.js RUN_ID), so a run named like a cast job cannot
// exist and the two namespaces cannot collide.
//
// Zero imports on purpose: app.js loads this statically, and nothing on that chain may reach the host
// repo's config.js (it snapshots env at first import; dev/demo.js sets the mock urls after app.js).

const CAST_PREFIX = 'cast:';

/**
 * @param {{runs: () => ({onEvent: Function} | undefined), cast: () => ({onEvent: Function} | undefined)}} services
 *   Late-bound getters: the manager is built before either service exists (each service needs the
 *   manager), so the router asks for the service on every event. An event that arrives before its
 *   service is bound is dropped — the services read their state from disk when they start.
 * @returns {(runId: string, evt: object) => void}
 */
export function createJobRouter({ runs, cast }) {
  return (runId, evt) => {
    if (typeof runId === 'string' && runId.startsWith(CAST_PREFIX)) {
      // This runs inside the manager's child 'close' handler. A throw here would skip the lane's pump
      // and wedge the cast queue; a rejected promise would be an unhandled rejection. The cast
      // service's state is rebuilt from the journals on its next read, so a failed handler is logged
      // and survived, never raised — and never re-routed to the run service.
      try {
        const out = cast()?.onEvent(runId, evt);
        if (out && typeof out.then === 'function') {
          out.then(undefined, (e) => console.error(`[cast] event handler failed for ${runId} (${evt?.type}): ${e?.message ?? e}`));
        }
      } catch (e) {
        console.error(`[cast] event handler failed for ${runId} (${evt?.type}): ${e?.message ?? e}`);
      }
      return;
    }
    runs()?.onEvent(runId, evt);
  };
}

export default { createJobRouter };
