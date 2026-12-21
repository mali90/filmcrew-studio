// Cast creator drafts (tech-design A.3 "Routes"): thin HTTP shims over the cast service (ctx.castSvc),
// which owns every rule — ids checked against the engine's own shapes, strict bodies, the per-draft
// mutex, the writer lock, and what a draft may still do. Nothing here builds a path from the client:
// a draft folder comes from its id alone, inside the service.
//
// app.js loads this module statically, and nothing on that chain may reach
// config.js (the demo server points the transports at its mocks after app.js loads).
//
// Every route states its own small body ceiling. The largest legitimate body here (a brief: 2000 +
// 1000 characters, or a profile edit: one text of 6000, or two) is a few dozen KiB; the server-wide
// 8 MiB is sized for screenplay prompts and would let a stray client post megabytes into a draft. A
// body past it is refused by the parser before any handler runs, so nothing is written.

import { MAX_UPLOAD_BYTES, readUpload } from '../lib/cast-upload.js';

/** The per-route body ceiling for every cast-draft route (app.js's 413 quotes it). */
export const CAST_BODY_LIMIT = 64 * 1024;

const sseHead = (reply) => {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
};
const sseSend = (reply, event) => {
  try { reply.raw.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* the client went away */ }
};

export function registerCastDraftRoutes(app) {
  const { castSvc, bus } = app.ctx;
  const opts = { bodyLimit: CAST_BODY_LIMIT };

  app.get('/api/cast/image-models', opts, async () => castSvc.imageModels());

  app.get('/api/cast/drafts', opts, async (req) => castSvc.list({ status: req.query?.status }));

  app.post('/api/cast/drafts', opts, async (req, reply) => reply.code(201).send(await castSvc.create(req.body)));

  app.get('/api/cast/drafts/:id', opts, async (req) => castSvc.get(req.params.id));

  // Only this route accepts a file. readUpload limits the actual file independently of
  // the enclosing multipart headers and text fields.
  app.post('/api/cast/drafts/:id/uploads', { bodyLimit: MAX_UPLOAD_BYTES + CAST_BODY_LIMIT }, async (req, reply) => {
    castSvc.assertId(req.params.id);
    const upload = await readUpload(req);
    return reply.code(201).send(await castSvc.upload(req.params.id, upload));
  });

  app.patch('/api/cast/drafts/:id', opts, async (req) => castSvc.patch(req.params.id, req.body));

  // Confirm both listed images and finished pictures. A retrieval changes only the latter.
  app.delete('/api/cast/drafts/:id', opts, async (req) => castSvc.remove(req.params.id, {
    images: req.query?.images, done: req.query?.done, updatedAt: req.query?.updatedAt, profileVersion: req.query?.profileVersion,
  }));

  // A quote: the same planner (and price table) as the order. Spends nothing, writes nothing.
  app.post('/api/cast/drafts/:id/estimate', opts, async (req) => castSvc.estimate(req.params.id, req.body));

  // The paid order: 202 {batch, queued, estUsd, unknownPrice?}. The body is required and carries a
  // clientToken — the same token again answers 200 {duplicate:true, batch} and buys nothing.
  app.post('/api/cast/drafts/:id/batches', opts, async (req, reply) => {
    const out = await castSvc.enqueueBatch(req.params.id, req.body);
    return reply.code(out.duplicate ? 200 : 202).send(out);
  });

  // Both take no body. A cancel never buys more; "Check again" is GETs only ($0), and 202 like an order.
  app.post('/api/cast/drafts/:id/batches/:bid/cancel', opts, async (req) => castSvc.cancelBatch(req.params.id, req.params.bid, req.body));
  app.post('/api/cast/drafts/:id/batches/:bid/retrieve', opts, async (req, reply) => reply.code(202).send(await castSvc.retrieve(req.params.id, req.params.bid, req.body)));

  // {hero, views, descriptions?, expect?:{hero, views}}: the whole set, and the one it was worked out from —
  // a 409 when the draft holds another by now. (A view that arrives joins the set by itself: no route does it.)
  app.put('/api/cast/drafts/:id/selection', opts, async (req) => castSvc.select(req.params.id, req.body));

  // Draft the profile with the person's LLM: 202 {queued, profile, note} — one LLM call, no image
  // spend (never "free").
  // {clientToken, expect?} checks the reviewed draft and text. A repeated click still returns 200 and calls nothing.
  app.post('/api/cast/drafts/:id/profile', opts, async (req, reply) => {
    const out = await castSvc.enqueueProfile(req.params.id, req.body);
    return reply.code(out.duplicate ? 200 : 202).send(out);
  });
  // {markdown, expect?, pending?}: an edit, a local file write, and the revision of the text it was based on — a 409
  // when the draft holds another by now. Answers {draft, textRev}: what the next edit expects.
  app.put('/api/cast/drafts/:id/profile', opts, async (req) => castSvc.saveProfile(req.params.id, req.body));
  // The text a save would write, to review and edit: {state, file, source, text, chars, rev, capped, textRev}.
  app.get('/api/cast/drafts/:id/profile', opts, async (req) => castSvc.readProfile(req.params.id));

  // The save: {expect:{name, style, hero, views, descriptions, profile}} — all the person reviewed (profile: its `rev`).
  // 201 {slug, files, profile, mode} — or 200 with the same body when it was already saved.
  app.post('/api/cast/drafts/:id/commit', opts, async (req, reply) => {
    const out = await castSvc.commit(req.params.id, req.body);
    return reply.code(out.status).send(out.body);
  });

  app.post('/api/cast/drafts/:id/discard', opts, async (req) => castSvc.discard(req.params.id, req.body));

  // One draft's live stream: the snapshot first, then the draft's own events (bus channel
  // `cast:<id>`). The subscription is taken BEFORE the snapshot is read, and events that arrive while
  // it is being read are sent after it — so no change can fall between the two. Duplicates are
  // harmless (the UI refetches on any event).
  app.get('/api/cast/drafts/:id/events', opts, async (req, reply) => {
    castSvc.assertId(req.params.id); // a 400 for a malformed id, before anything is opened
    const channel = `cast:${req.params.id}`;
    const pending = [];
    let live = false;
    let closed = false;
    let keepAlive = null;
    const unsub = bus.subscribe(channel, (evt) => { if (live) sseSend(reply, evt); else pending.push(evt); });
    const close = () => { closed = true; clearInterval(keepAlive); unsub(); };
    req.raw.on('close', close);
    let snapshot;
    try {
      snapshot = await castSvc.get(req.params.id); // 404 for a draft that does not exist
    } catch (e) {
      close();
      throw e;
    }
    reply.hijack(); // the stream is written by hand from here on
    if (closed) { reply.raw.end(); return; } // the client left while the snapshot was read
    sseHead(reply);
    sseSend(reply, { type: 'snapshot', draft: snapshot.draft });
    for (const evt of pending.splice(0)) sseSend(reply, evt);
    live = true;
    keepAlive = setInterval(() => { try { reply.raw.write(': keep-alive\n\n'); } catch { /* gone */ } }, 15000);
    keepAlive.unref?.();
  });
}

export default { registerCastDraftRoutes, CAST_BODY_LIMIT };
