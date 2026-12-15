// Run actions — thin HTTP shims over run-service. Money-bearing actions (render, rerender-job,
// approve+upscale) return 202 with the queue position; free actions run immediately.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isRunId } from '../lib/paths.js';

export function registerActionRoutes(app) {
  const { svc, castSvc, mgr } = app.ctx;

  const guard = (req) => {
    if (!isRunId(req.params.id)) throw Object.assign(new Error('no such run'), { statusCode: 404, hint: 'check the library' });
    const run = svc.detail(req.params.id);
    if (!run) throw Object.assign(new Error('no such run'), { statusCode: 404, hint: 'check the library' });
    return run;
  };

  app.post('/api/runs/:id/render', async (req, reply) => {
    guard(req);
    const mode = req.body?.mode === 'probe' ? 'probe' : 'full';
    const r = svc.render(req.params.id, { mode });
    return reply.code(202).send(r);
  });

  app.post('/api/runs/:id/revise', async (req, reply) => {
    guard(req);
    const { feedback, scope } = req.body ?? {};
    if (!feedback || !String(feedback).trim()) throw Object.assign(new Error('feedback is required'), { statusCode: 400, hint: 'say what should change — it re-runs the planning agents' });
    const r = svc.revise(req.params.id, { feedback: String(feedback).trim(), scope });
    return reply.code(202).send(r);
  });

  app.post('/api/runs/:id/rerender-job', async (req, reply) => {
    guard(req);
    const { jobId, cascade = false, feedback, take, boundaries, seedMode } = req.body ?? {};
    if (!jobId) throw Object.assign(new Error('jobId is required'), { statusCode: 400, hint: 'which job should be re-rendered, e.g. K2' });
    // `boundaries` (auto|both|start|end|none) and `seedMode` (fix|fresh) are validated in the
    // service, so a programmatic caller gets the same 400 the HTTP one does. Both are forwarded RAW
    // for that reason: coercing a bad value here would turn a 400 into a silent default, and the
    // seed mode in particular decides what a paid re-render is sent.
    const r = svc.rerenderJob(req.params.id, { jobId, cascade: !!cascade, feedback, take: Number(take) || undefined, boundaries, seedMode });
    return reply.code(202).send(r);
  });

  app.post('/api/runs/:id/assemble', async (req, reply) => {
    guard(req);
    const r = svc.assemble(req.params.id, { composition: req.body?.composition });
    return reply.code(202).send(r);
  });

  app.post('/api/runs/:id/approve', async (req, reply) => {
    guard(req);
    // `provider` (fal|segmind) picks who runs the paid Topaz tail — validated in the service, so a
    // programmatic caller gets the same 400 the HTTP one does.
    const r = svc.approve(req.params.id, { upscale: !!req.body?.upscale, cut: req.body?.cut, provider: req.body?.provider });
    return r.queued ? reply.code(202).send(r) : r; // 202 = paid upscale queued; 200 = recorded instantly
  });

  // Reopen a delivered run so it can be changed again — the front door for the finalize guard every
  // spending action above now enforces. Free: it moves one timestamp in the manifest and deletes
  // nothing (the delivered file stays on disk, and stays linked until a new approval supersedes it).
  app.post('/api/runs/:id/reopen', async (req) => {
    guard(req);
    return svc.reopen(req.params.id);
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    guard(req);
    return { cancelled: svc.cancel(req.params.id) };
  });

  // Cancel ONE queued or running job by its queue id (j<N>) or its exact run id, as the queue strip
  // lists it — for work that is not a run too: a voice mint (`voice-<name>`), whose cancel the
  // run-scoped route above has always 404'd, and a cast job (`cast:<draft>/<batch>`), whose cancel
  // the cast service records in its draft (it takes the draft's lock first; a held lock is a 409
  // and cancels nothing). Only a job the manager holds right now is found: anything else is a 404.
  // Any other job is cancelled by its own queue id, so a run's sibling jobs are never touched; the
  // run service records it from the manager's own 'error' event, exactly as for a run cancel.
  // {runId}: the job with that queue id must also be that run's, or nothing is cancelled. Two voice mints of
  // one character share a run id, and queue ids start at j1 again with the server: only both name one job.
  app.post('/api/queue/:queueId/cancel', async (req) => {
    const body = req.body ?? {};
    const { runId, ...more } = typeof body === 'object' && !Array.isArray(body) ? body : { body };
    if (Object.keys(more).length || (runId !== undefined && typeof runId !== 'string')) {
      throw Object.assign(new Error('a cancel takes no body but {"runId": "…"}'), { statusCode: 400, hint: 'POST it empty, or with the run id the queue lists — nothing was cancelled' });
    }
    const want = String(req.params.queueId ?? '');
    const q = mgr.snapshot();
    const jobs = [...q.active, ...q.queued];
    const job = runId === undefined ? jobs.find((j) => j.id === want) ?? jobs.find((j) => j.runId === want)
      : jobs.find((j) => j.id === want && j.runId === runId);
    if (!job) throw Object.assign(new Error('no such job in the queue'), { statusCode: 404, hint: 'it may have finished already — the queue lists only work that is waiting or running' });
    if (castSvc.owns(job.runId)) return { ...(await castSvc.cancelJob(job.runId)), jobId: job.id, runId: job.runId };
    // THIS job, by its queue id alone: a queued run named like that id must not be taken instead.
    return { cancelled: mgr.cancel(job.id, { exactId: true }), jobId: job.id, runId: job.runId };
  });

  // Clear a persisted lastError so a run with healthy artifacts returns to its disk-derived state
  // (a failed revision or upscale must not strand an already-paid-for master on attention).
  app.post('/api/runs/:id/dismiss-error', async (req) => {
    guard(req);
    return svc.dismissError(req.params.id);
  });

  // Re-run the engine on a run whose planning failed or was interrupted (LLM cost, no render).
  app.post('/api/runs/:id/plan', async (req) => {
    guard(req);
    return svc.plan(req.params.id);
  });

  // Recover from a content-policy flag: revise the plan with canned benign-rewording + Seedance
  // guidance so the next render dodges the moderation false positive (LLM cost, no render).
  app.post('/api/runs/:id/revise-content-policy', async (req) => {
    guard(req);
    return svc.reviseForContentPolicy(req.params.id);
  });

  // Reveal the final (or the run dir) in the OS file manager — darwin only; harmless elsewhere.
  app.post('/api/runs/:id/reveal', async (req) => {
    const run = guard(req);
    const target = run.manifest?.approved?.final && fs.existsSync(run.manifest.approved.final)
      ? run.manifest.approved.final
      : svc.dirFor(req.params.id);
    if (process.platform === 'darwin') { spawn('open', ['-R', target], { stdio: 'ignore', detached: true }).unref(); return { revealed: true }; }
    return { revealed: false, path: target };
  });
}

export default { registerActionRoutes };
