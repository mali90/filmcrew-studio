// The AI cast creator, end to end on the zero-spend demo (mock fal, mock Segmind, fake LLM): describe
// a character, generate looks, draw views from the chosen one, draft the profile, save — and discard a
// draft. The demo counts what would have been BILLED, at the mocks, so every money claim here is judged
// by what left the process, and every claim about a picture by its bytes, never by what the page said.
//
// SPEC (A3, ux-spec §9 as adjusted to the A2 server; runs against `node web/server/dev/demo.js`):
//   1. nothing leaves before a click: typing, styles, Options and the steps move no counter and create
//      no draft
//   2. the first paid click asks once, in words that cover images, and Cancel sends nothing; after it the
//      image counter rises by EXACTLY the number the button quoted
//   3. the views are drawn from the chosen look — the bytes each view submit carried are that look's —
//      and a reload brings back the step, the look and the spend
//   4. the profile draft is one LLM call and no image submit
//   5. the save writes <slug>-01..04 and nothing more, with -01 byte-equal to the chosen look
//   6. discarding a draft says how many images go, "Keep it" keeps them, and then they go
//   7. money when things go wrong, against the real server: a double click buys once; an order whose draft
//      changed since the price was shown buys nothing until the new price has been seen; an image that was
//      accepted and never came back is fetched, not bought again; a refused one is not sent again
//   8. a batch waiting in the queue is called off from Home before anything of it is sent, and the one that
//      was drawing says it is ready, with the way back to its draft
//   9. looks ordered on Segmind are submitted there and not at fal, and its receipts replace the estimate
//  10. a second tab that has not heard of an order sells nothing at a price for a draft it does not show
//  11. words typed the moment before a reload are on the draft after it
// The render counter never moves in any of it.
// Needs two demo hooks (specified in web/server/test/unit/demo-cast-hooks.test.js):
//   GET /__demo/image-requests  {fal: [{path, inputs: [sha256]}], segmind: […]} — one row per image submit
//   GET /__demo/llm-calls       {total, profile} — what the fake LLM was asked
// The tests under 7 and 8 arm the mock's image knobs (/__demo/image-opts); every test starts with them off.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/** Where the demo keeps the saved characters' images (runs-demo is its own workspace, never the repo's). */
const REFS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runs-demo/cast/elements/references');

type Submits = { fal: number; segmind: number };
type ImageRequest = { path: string; inputs: string[] };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const images = async (request: APIRequestContext) => (await (await request.get('/__demo/image-submits')).json()) as Submits;
const renders = async (request: APIRequestContext) => (await (await request.get('/__demo/submits')).json()) as Submits;
const imageRequests = async (request: APIRequestContext) => (await (await request.get('/__demo/image-requests')).json()) as { fal: ImageRequest[]; segmind: ImageRequest[] };
const llmCalls = async (request: APIRequestContext) => (await (await request.get('/__demo/llm-calls')).json()) as { total: number; profile: number };
/** Everything the mocks and the fake LLM have been asked for so far. */
const asked = async (request: APIRequestContext) => ({ images: await images(request), renders: await renders(request), llm: await llmCalls(request) });
type Draft = {
  images: { id: string; status: string; role: string; url: string | null }[];
  batches: { kind: string; state: string }[];
  selection: { hero: string | null; views: string[] };
  profile: { state: string };
  totals: { estUsd: number; billedUsd: number };
};
const draft = async (request: APIRequestContext, id: string) => ((await (await request.get(`/api/cast/drafts/${id}`)).json()) as { draft: Draft }).draft;
const bytes = async (request: APIRequestContext, url: string) => Buffer.from(await (await request.get(url)).body());

const radios = (page: Page) => page.getByRole('radiogroup', { name: 'Looks' }).getByRole('radio');
const rail = (page: Page) => page.getByRole('complementary', { name: 'Character so far' });
const spent = (page: Page) => rail(page).locator('dl > div', { hasText: 'spent so far' }).locator('dd');
const generateLooks = (page: Page) => page.getByRole('button', { name: /^generate \d+ looks?\b/i });
const step = (page: Page, name: string) => page.getByRole('navigation', { name: 'Character steps' }).getByRole('button', { name: new RegExp(`\\b${name}\\b`) });
const heading = (page: Page, name: string) => page.getByRole('heading', { level: 2, name });
const firstPaidQuestion = (page: Page) => page.getByRole('dialog', { name: 'This one spends real money' });

/** Everything the page asked the cast routes to change, as it left the browser (the list of drafts
 *  hides a draft with no image yet, so "no draft was created" is only provable here). */
function castChanges(page: Page) {
  const sent: string[] = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (r.method() !== 'GET' && pathname.startsWith('/api/cast/')) sent.push(`${r.method()} ${pathname}`);
  });
  return sent;
}
const orders = (sent: string[]) => sent.filter((r) => r.startsWith('POST ') && r.endsWith('/batches')).length;

/** The demo's cast workspace persists between local runs, so a name is used once. */
const unique = (name: string) => `${name} ${Date.now().toString(36)}`;

/** In by the Cast page's own door; then who they are, and how many looks to ask for. */
async function describeThem(page: Page, name: string, count: 1 | 2) {
  await page.goto('/cast');
  await page.getByRole('link', { name: /^new character$/i }).click();
  await expect(page).toHaveURL(/\/cast\/new$/);
  await expect(heading(page, 'Describe them')).toBeVisible();
  await page.getByLabel(/^name/i).fill(name);
  await page.getByLabel(/who are they/i).fill('A night-shift baker who sings to her dough and names every loaf');
  await page.getByRole('button', { name: /options/i }).click();
  await page.getByRole('radiogroup', { name: /looks per batch/i }).getByRole('radio', { name: String(count) }).click();
}

const draftId = async (page: Page) => {
  await expect(page).toHaveURL(/\/cast\/drafts\/\d{8}-\d{6}-[0-9a-f]{4}$/);
  return /drafts\/([^/?#]+)/.exec(page.url())![1]!;
};

/** A draft with that many looks, drawn. For the tests that start further on: the first-paid question,
 *  which has a test of its own, counts as answered. */
async function drawLooks(page: Page, name: string, count: 1 | 2) {
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  await describeThem(page, name, count);
  await generateLooks(page).click();
  const id = await draftId(page);
  await expect(radios(page)).toHaveCount(count, { timeout: 60_000 });
  return id;
}

/** Choose the SECOND look, so that "the first one" can never pass for it. Gives back its bytes and its url. */
async function chooseSecondLook(page: Page, request: APIRequestContext) {
  const src = async (k: number) => (await radios(page).nth(k).locator('img').getAttribute('src'))!;
  const chosenUrl = await src(1);
  const [other, chosen] = [await bytes(request, await src(0)), await bytes(request, chosenUrl)];
  expect(sha256(chosen), 'the two looks are different images').not.toBe(sha256(other));
  await radios(page).nth(1).click();
  await rail(page).getByRole('button', { name: /use this look/i }).click();
  await expect(heading(page, 'Reference views')).toBeFocused();
  return { chosen, chosenUrl };
}

/** Wait until the draft holds these batches, every one of them finished: nothing more is on its way then. */
const finished = (request: APIRequestContext, id: string, ...batches: string[]) =>
  expect.poll(async () => (await draft(request, id)).batches.map((b) => `${b.kind} ${b.state}`), { timeout: 60_000 }).toEqual(batches.map((kind) => `${kind} done`));

/** The three views the set still lacks, ordered and drawn. */
async function drawViews(page: Page, request: APIRequestContext, id: string) {
  await page.getByRole('button', { name: /^generate 3 views\b/i }).click();
  await finished(request, id, 'looks', 'views');
}
/** Finished views are in the set by themselves — the server puts each there as it arrives — and a save copies only the set. */
const joinedTheSet = (request: APIRequestContext, id: string) =>
  expect.poll(async () => (await draft(request, id)).selection.views.length, 'all three views are in the set').toBe(3);

/** Arm the fal mock's image knobs (test/helpers/fal-server.js). A knob it does not read is refused. */
const arm = async (request: APIRequestContext, fal: Record<string, unknown>) =>
  expect((await request.post('/__demo/image-opts', { data: { fal } })).status()).toBe(200);
const HEALTHY = { imageStatusFail: false, imageRefusal: null, imageRefusalTimes: null, imageDelayMs: 0 };
/** The image counter, `n` further on, and every other one where it was. */
const imagesMore = (before: Awaited<ReturnType<typeof asked>>, n: number) => ({ ...before, images: { ...before.images, fal: before.images.fal + n } });

test.beforeEach(async ({ request }) => {
  await request.post('/__demo/env-reset', { data: { complete: true } });
  await arm(request, HEALTHY);
});
test.afterAll(async ({ request }) => arm(request, HEALTHY)); // the demo is one world, shared with every other spec

test('nothing leaves before a click: typing, styles, Options and the steps buy, price and save nothing', async ({ page, request }) => {
  const before = await asked(request);
  const sent = castChanges(page);
  await describeThem(page, unique('Bea'), 2);
  await page.getByLabel(/how do they look/i).fill('short silver hair, round glasses, flour-dusted yellow apron');
  const styles = page.getByRole('radiogroup', { name: 'Art style' });
  for (const name of [/anime/i, /claymation/i, /3d animated/i]) await styles.getByRole('radio', { name }).click();
  const models = page.getByRole('radiogroup', { name: 'Image model' });
  for (const name of [/flare/i, /sunburst/i]) await models.getByRole('radio', { name }).click();
  await page.getByRole('radiogroup', { name: /looks per batch/i }).getByRole('radio', { name: '4' }).click();
  await step(page, 'Profile').click();
  await expect(heading(page, 'Profile')).toBeFocused();
  await step(page, 'Save').click();
  await expect(heading(page, 'Save to your cast')).toBeFocused();
  await step(page, 'Describe').click();
  await expect(generateLooks(page), 'the order is there to be placed').toBeEnabled();

  await page.waitForTimeout(1500); // past every autosave and any background pricing
  expect(sent, 'no draft was created, nothing was priced, nothing was ordered').toEqual([]);
  expect(await asked(request), 'no image, no render, no LLM call').toEqual(before);
});

test('the first paid click asks once, Cancel sends nothing, and Continue buys exactly what the button said', async ({ page, request }) => {
  const before = await asked(request);
  const sent = castChanges(page);
  await describeThem(page, unique('Bea'), 2);
  const generate = generateLooks(page);
  await expect(generate).toContainText(/≈ \$\d+\.\d\d/);
  const label = (await generate.textContent())!;
  const quoted = { images: Number(/generate (\d+) look/i.exec(label)![1]), total: /≈ \$\d+\.\d\d/.exec(label)![0] };
  expect(quoted).toEqual({ images: 2, total: '≈ $0.11' });

  await generate.click();
  await expect(firstPaidQuestion(page)).toContainText('Generating images and rendering video call your provider');
  expect(sent, 'the question comes before anything is sent').toEqual([]);
  await firstPaidQuestion(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(firstPaidQuestion(page)).toBeHidden();
  await page.waitForTimeout(500); // long enough for an order to have left
  expect(sent, 'Cancel created nothing').toEqual([]);
  expect(await asked(request), 'Cancel bought nothing').toEqual(before);

  await generate.click();
  await firstPaidQuestion(page).getByRole('button', { name: 'Continue' }).click();
  await finished(request, await draftId(page), 'looks');
  expect(await asked(request), 'the images on the button, and nothing else').toEqual({ ...before, images: { ...before.images, fal: before.images.fal + quoted.images } });
  expect(orders(sent), 'one click, one order').toBe(1);
  await expect(radios(page), 'each of them a look to choose').toHaveCount(quoted.images);
  await expect(spent(page), 'the draft has cost what the button said').toHaveText(quoted.total);
});

test('views are drawn from the chosen look, and a reload brings back the step, the look and the spend', async ({ page, request }) => {
  const id = await drawLooks(page, unique('Bea'), 2);
  const sent = castChanges(page);
  const before = await asked(request);
  const { chosen, chosenUrl } = await chooseSecondLook(page, request);
  expect(await asked(request), 'choosing buys nothing').toEqual(before);

  const requestsBefore = (await imageRequests(request)).fal.length;
  await drawViews(page, request, id);
  const drawn = (await imageRequests(request)).fal.slice(requestsBefore);
  expect(drawn, 'three views, one submit each').toHaveLength(3);
  for (const r of drawn) {
    expect(r.path, 'sent as an edit of a picture').toMatch(/\/edit$/);
    expect(r.inputs, 'each drawn from the chosen look alone').toEqual([sha256(chosen)]);
  }
  await joinedTheSet(request, id);
  expect(sent.filter((r) => r.startsWith('PUT ')), 'this page wrote the set once: to choose the look').toEqual([`PUT /api/cast/drafts/${id}/selection`]);
  const after = await asked(request);
  expect(after, 'the three views, and nothing else').toEqual({ ...before, images: { ...before.images, fal: before.images.fal + 3 } });
  expect(orders(sent), 'one click, one order').toBe(1);

  const { totals } = await draft(request, id);
  expect(totals.billedUsd, 'the mock sends no receipts, so it is all an estimate').toBe(0);
  const total = `≈ $${totals.estUsd.toFixed(2)}`;
  await expect(spent(page)).toHaveText(total);
  await page.reload();
  await expect(heading(page, 'Reference views')).toBeVisible();
  await expect(rail(page).locator('img').first(), 'the same look').toHaveAttribute('src', chosenUrl);
  await expect(spent(page)).toHaveText(total);
  await expect(rail(page).getByRole('list', { name: 'The set so far' }).getByRole('listitem')).toHaveCount(4);
  expect(await asked(request), 'coming back buys nothing').toEqual(after);
});

test('the profile draft is one LLM call and no image, and its button names no price', async ({ page, request }) => {
  const before = await asked(request);
  const sent = castChanges(page);
  const name = unique('Bea');
  await describeThem(page, name, 2);
  await step(page, 'Profile').click();
  const draftProfile = page.getByRole('button', { name: /^draft the profile\b/i });
  await expect(draftProfile).not.toContainText('$');
  const drafting = page.getByRole('group', { name: 'Drafting the profile' });
  await expect(drafting).toContainText('Uses your LLM');
  await expect(drafting, 'LLM work is never called free').not.toContainText(/free/i);

  await draftProfile.click();
  const text = page.getByRole('textbox', { name: /profile/i });
  await expect(text).toHaveValue(/## Personality & voice/, { timeout: 60_000 });
  await expect(text, 'about this character').toHaveValue(new RegExp(`^# ${name}$`, 'm'));
  const id = await draftId(page);
  await expect.poll(async () => (await draft(request, id)).profile.state, 'no other draft of it is on its way').toBe('ready');
  expect(sent, 'the draft, and one request for its profile').toEqual(['POST /api/cast/drafts', `POST /api/cast/drafts/${id}/profile`]);
  expect(await asked(request), 'exactly one call, for the profile, and no image').toEqual({
    ...before, llm: { total: before.llm.total + 1, profile: before.llm.profile + 1 },
  });
});

test('the save writes <slug>-01 to -04, the chosen look first, and buys nothing', async ({ page, request }) => {
  const name = unique('Bea');
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const id = await drawLooks(page, name, 2);
  const { chosen } = await chooseSecondLook(page, request);
  await drawViews(page, request, id);
  await joinedTheSet(request, id);
  const before = await asked(request);

  await rail(page).getByRole('button', { name: /next: profile/i }).click();
  await rail(page).getByRole('button', { name: /next: save/i }).click();
  await expect(heading(page, 'Save to your cast')).toBeFocused();
  for (const n of [1, 2, 3, 4]) await expect(page.getByText(`${slug}-0${n}.png`).first()).toBeVisible();
  const { images: drawn, selection } = await draft(request, id);
  await rail(page).getByRole('button', { name: /^save character\b/i }).click();
  await expect(page).toHaveURL(new RegExp(`/cast/${slug}\\?welcome=1$`));
  await expect(page.getByText(/is in your cast\. Give them a voice below/)).toBeVisible();

  const saved = readdirSync(REFS).filter((f) => f.startsWith(`${slug}-`) && !f.endsWith('.txt')).sort();
  expect(saved, 'the look and its three views — no fifth file').toEqual([1, 2, 3, 4].map((n) => `${slug}-0${n}.png`));
  const onDisk = saved.map((f) => readFileSync(path.join(REFS, f)));
  expect(onDisk[0]!.equals(chosen), '-01 is the chosen look, byte for byte').toBe(true);
  for (const [k, viewId] of selection.views.entries()) {
    const view = await bytes(request, drawn.find((i) => i.id === viewId)!.url!);
    expect(onDisk[k + 1]!.equals(view), `${saved[k + 1]} is view ${k + 1} of the set`).toBe(true);
  }
  expect(await asked(request), 'the save bought nothing').toEqual(before);
});

test('a draft card says how many images a discard deletes; "Keep it" keeps them, "Discard draft" does not', async ({ page, request }) => {
  const name = unique('Pip');
  const id = await drawLooks(page, name, 1);
  const before = await asked(request);
  await page.goto('/cast');
  const card = page.locator('article', { hasText: name });
  const dialog = page.getByRole('dialog', { name: 'Discard this draft?' });
  const openDialog = async () => {
    await card.hover(); // the button shows itself to a pointer over the card, and to the keyboard
    await card.getByRole('button', { name: `Discard ${name}` }).click();
  };

  await openDialog();
  await expect(dialog).toContainText(/\b1 generated image\b/);
  await expect(dialog).toContainText("can't be undone");
  await dialog.getByRole('button', { name: 'Keep it' }).click();
  await expect(dialog).toBeHidden();
  await expect(card).toBeVisible();
  const { images: kept } = await draft(request, id);
  expect(kept).toHaveLength(1);
  expect((await request.get(kept[0]!.url!)).status(), 'the image is still on disk').toBe(200);

  await openDialog();
  await dialog.getByRole('button', { name: 'Discard draft' }).click();
  await expect(card).toBeHidden();
  expect((await request.get(`/api/cast/drafts/${id}`)).status(), 'the draft is gone').toBe(404);
  expect((await request.get(kept[0]!.url!)).status(), 'and so is its image').toBe(404);
  expect(await asked(request)).toEqual(before);
});

test('discarding from the creator says the same, and goes back to the Cast page', async ({ page, request }) => {
  const id = await drawLooks(page, unique('Pip'), 1);
  const before = await asked(request);
  await rail(page).getByRole('button', { name: /^discard draft\b/i }).click();
  const dialog = page.getByRole('dialog', { name: 'Discard this draft?' });
  await expect(dialog).toContainText(/\b1 generated image\b/);
  await expect(dialog).toContainText("can't be undone");
  await dialog.getByRole('button', { name: 'Discard draft' }).click();
  await expect(page).toHaveURL(/\/cast$/);
  expect((await request.get(`/api/cast/drafts/${id}`)).status(), 'the draft is gone').toBe(404);
  expect(await asked(request)).toEqual(before);
});

test('a double click on Generate is one draft, one order and the images of one batch', async ({ page, request }) => {
  const before = await asked(request);
  const sent = castChanges(page);
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  await describeThem(page, unique('Bea'), 2);
  await generateLooks(page).dblclick();
  const id = await draftId(page);
  await finished(request, id, 'looks');
  await page.waitForTimeout(1000); // past the double-click window: a second order would be out by now
  expect(sent.filter((r) => r === 'POST /api/cast/drafts'), 'one draft').toHaveLength(1);
  expect(orders(sent), 'one order').toBe(1);
  expect((await draft(request, id)).batches, 'one batch').toHaveLength(1);
  expect(await asked(request)).toEqual(imagesMore(before, 2));
});

test('a draft that changed since the price was shown: the order buys nothing, and the new price is seen before the next click', async ({ page, request }) => {
  const id = await drawLooks(page, unique('Bea'), 2);
  const more = page.getByRole('button', { name: /^generate 2 more looks\b/i });
  await expect(more).toContainText('≈ $0.11');
  const before = await asked(request);

  // Another tab picks a cheaper model at the very moment the order leaves: what the server answers is its own 409.
  const answers: number[] = [];
  await page.route(`**/api/cast/drafts/${id}/batches`, async (route) => {
    if (!answers.length) expect((await request.patch(`/api/cast/drafts/${id}`, { data: { model: 'nano-banana-3@fal' } })).status()).toBe(200);
    const response = await route.fetch();
    answers.push(response.status());
    await route.fulfill({ response });
  });
  await more.click();
  await expect(page.getByText(/changed since the price was shown — nothing was bought/)).toBeVisible();
  await expect(more, 'the new price is on the button').toContainText('≈ $0.08');
  expect(answers).toEqual([409]);
  expect(await asked(request), 'the click at the old price bought nothing').toEqual(before);
  expect((await draft(request, id)).batches).toHaveLength(1);

  const requestsBefore = (await imageRequests(request)).fal.length;
  await more.click();
  await finished(request, id, 'looks', 'looks');
  expect(answers).toEqual([409, 202]);
  expect(await asked(request)).toEqual(imagesMore(before, 2));
  for (const r of (await imageRequests(request)).fal.slice(requestsBefore)) expect(r.path, 'on the model the new price is for').toMatch(/nano-banana-3/);
});

test('views ordered in one tab are not for sale in another that has not heard of it: it reads the draft first, and shows them', async ({ page, request, context }) => {
  const id = await drawLooks(page, unique('Bea'), 2);
  await chooseSecondLook(page, request);
  const deaf = await context.newPage();
  await deaf.route(/\/api\/(cast\/drafts\/[^/]+\/)?events$/, (route) => route.abort());
  await deaf.goto(`/cast/drafts/${id}`);
  await expect(deaf.getByRole('button', { name: /^generate 3 views\b/i })).toBeEnabled();
  await step(deaf, 'Look').click();
  await expect(heading(deaf, 'Pick a look')).toBeVisible();

  await drawViews(page, request, id);
  const before = await asked(request);
  await step(deaf, 'Views').click(); // it asks for the price now, and the server's is for another draft than this one
  await expect(deaf.getByRole('button', { name: 'Three-quarter view, done, take 1 of 1' })).toBeVisible();
  await expect(deaf.getByRole('button', { name: /^generate \d views?\b/i })).toHaveCount(0);
  expect((await draft(request, id)).batches.map((b) => b.kind)).toEqual(['looks', 'views']);
  expect(await asked(request), 'looking buys nothing').toEqual(before);
});

test('words typed the moment before a reload are there after it: the description, and the profile text', async ({ page, request }) => {
  await drawLooks(page, unique('Bea'), 1);
  const who = page.getByLabel(/who are they/i);
  await step(page, 'Describe').click();
  await who.fill('A day-shift baker who hums');
  await page.reload();
  await expect(who).toHaveValue('A day-shift baker who hums');
  const text = page.getByRole('textbox', { name: 'Profile text' });
  await step(page, 'Profile').click();
  await expect(text).toBeEditable();
  await text.fill('# Bea\n\nShe hums.');
  await page.reload();
  await expect(text).toHaveValue('# Bea\n\nShe hums.');
  expect((await (await request.get(`/api/cast/drafts/${await draftId(page)}/profile`)).json()).text).toBe('# Bea\n\nShe hums.');
});

test('an image that was accepted and never came back is fetched by "Check again", never bought again', async ({ page, request }) => {
  const before = await asked(request);
  await arm(request, { imageStatusFail: true });
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  await describeThem(page, unique('Bea'), 1);
  await generateLooks(page).click();
  const id = await draftId(page);
  const check = page.getByRole('button', { name: 'Check again' });
  await expect(check).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('group', { name: 'Look 1', exact: true })).toContainText('Outcome unknown');
  await expect(page.getByText(/fal\.ai may have accepted this request, so it may have been billed/)).toBeVisible();
  await expect(rail(page)).toContainText('≈ $0.05 of that — 1 unconfirmed');
  await expect(page.getByRole('button', { name: /try again|retry/i }), 'nothing here offers to buy it again').toHaveCount(0);

  await page.reload(); // …and coming back to it sends nothing either
  await expect(check).toBeVisible();
  await page.waitForTimeout(1500);
  expect(await asked(request), 'one submit, and never another by itself').toEqual(imagesMore(before, 1));

  await arm(request, HEALTHY);
  await check.click();
  await expect(radios(page), 'the picture that was paid for').toHaveCount(1, { timeout: 60_000 });
  await expect(rail(page)).not.toContainText('may have billed');
  expect((await request.get((await draft(request, id)).images[0]!.url!)).status()).toBe(200);
  expect(await asked(request), 'fetching it was no submit').toEqual(imagesMore(before, 1));
});

test('a refused look says who refused it and that it may still bill, and is never sent again', async ({ page, request }) => {
  const before = await asked(request);
  await arm(request, { imageRefusal: 'http422', imageRefusalTimes: 1 });
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  await describeThem(page, unique('Bea'), 2);
  await generateLooks(page).click();
  const id = await draftId(page);
  const refused = page.getByText(/^GPT Image 2\.6 Sunburst on fal\.ai refused this image — reason: .+ It may still bill — the provider doesn't say\.$/);
  await expect(refused).toBeVisible({ timeout: 60_000 });
  await expect(radios(page), 'the other one arrived').toHaveCount(1, { timeout: 60_000 });
  await expect(rail(page)).toContainText('≈ $0.05 of that — 1 refused');
  await expect(page.getByRole('button', { name: /try again|check again/i })).toHaveCount(0);
  await page.waitForTimeout(1500);
  expect((await draft(request, id)).images.map((i) => i.status).sort()).toEqual(['done', 'refused']);
  expect(await asked(request), 'two submits for two looks').toEqual(imagesMore(before, 2));
});

test('a waiting batch is called off from Home before any of it is sent; the other one says when it is ready', async ({ page, request }) => {
  const before = await asked(request);
  await arm(request, { imageDelayMs: 8000 }); // the first batch holds the cast lane while the rest happens
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  const name = unique('Bea');
  await describeThem(page, name, 1);
  await generateLooks(page).click();
  const id = await draftId(page);
  await page.getByRole('button', { name: /^generate 1 more look\b/i }).click();
  await expect.poll(async () => (await draft(request, id)).batches.map((b) => b.state)).toEqual(['running', 'queued']);

  await page.getByRole('link', { name: 'Filmcrew Studio' }).click(); // not a reload: the app goes on listening
  const queue = page.getByRole('region', { name: 'Queue' });
  await expect(queue.getByRole('link', { name, exact: true }), 'both jobs, by the character they are for').toHaveCount(2);
  for (const link of await queue.getByRole('link').all()) await expect(link).toHaveAttribute('href', `/cast/drafts/${id}`);
  // with the colon of a cast job's id: on a fresh workspace Home also lists the demo's own `cast` folder
  await expect(page.locator('a[href*="/runs/cast:"]'), 'a draft is no run').toHaveCount(0);
  await expect(page.getByRole('banner').getByRole('button', { name: 'Generating looks…' })).toBeVisible();
  await queue.getByRole('button', { name: `Cancel queued generating looks for cast:${id}/b002` }).click();
  await expect.poll(async () => (await draft(request, id)).batches.map((b) => b.state)).toEqual(['running', 'cancelled']);

  await expect(page.getByText(`${name}'s looks are ready.`)).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/cast/drafts/${id}$`));
  await expect(radios(page)).toHaveCount(1);
  expect((await draft(request, id)).images.map((i) => i.status)).toEqual(['done', 'not-sent']);
  expect(await asked(request), 'only the first batch was ever sent').toEqual(imagesMore(before, 1));
});

test('on Segmind the looks are bought there and nowhere else, at its price, and its receipts replace the estimate', async ({ page, request }) => {
  const before = await asked(request);
  await page.addInitScript(() => localStorage.setItem('kva-paid-confirmed', '1'));
  await describeThem(page, unique('Bea'), 2);
  await page.getByRole('radiogroup', { name: 'Provider' }).getByRole('radio', { name: 'Segmind' }).click();
  await expect(page.getByText(/^2 looks × ≈ \$0\.056 · GPT Image 2\.6 Sunburst on Segmind$/)).toBeVisible();
  await expect(generateLooks(page)).toContainText('≈ $0.11');
  expect(await asked(request), 'choosing a provider buys nothing').toEqual(before);

  await generateLooks(page).click();
  const id = await draftId(page);
  await finished(request, id, 'looks');
  expect(await asked(request)).toEqual({ ...before, images: { ...before.images, segmind: before.images.segmind + 2 } });
  const { totals } = await draft(request, id);
  expect(totals.billedUsd, 'the mock sends receipts').toBeGreaterThan(0);
  expect(totals.estUsd, 'one for every image, so nothing is an estimate any more').toBe(0);
  await expect(spent(page)).toHaveText(`$${totals.billedUsd.toFixed(2)}`);
});
