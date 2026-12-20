// A4 on the real loopback demo. Its provider and planner counters are shared,
// so each test compares the change with its own starting point.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { solidPng } from '../../../test/helpers/png.js';
import type { CastHistory, CastDraft } from '../../shared/api-types';

const cast = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runs-demo/cast');
const reference = (file: string) => path.join(cast, 'elements/references', file);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const unique = () => 'Robin ' + Date.now().toString(36);
const fileOf = (n: number) => ({ name: 'reference.png', mimeType: 'image/png', buffer: solidPng(576, 576, [80, n * 35, 120]) });
const get = async (request: APIRequestContext, url: string) => {
  const r = await request.get(url);
  expect(r.ok(), url).toBeTruthy();
  return r.json();
};
const counts = async (request: APIRequestContext) => ({
  images: await get(request, '/__demo/image-submits'),
  renders: await get(request, '/__demo/submits'),
  llm: await get(request, '/__demo/llm-calls'),
});
const history = async (request: APIRequestContext, slug: string): Promise<CastHistory> => get(request, '/api/cast/profiles/' + slug + '/history');
const draft = async (request: APIRequestContext, id: string): Promise<CastDraft> => (await get(request, '/api/cast/drafts/' + id)).draft;
const currentId = (page: Page) => page.url().split('/').at(-1)!;
const button = (page: Page, name: RegExp) => page.getByRole('button', { name }).filter({ visible: true });
const step = (page: Page, name: string) => page.getByRole('navigation', { name: 'Character steps' }).getByRole('button', { name: new RegExp('^' + name) });
const choose = async (page: Page, n: number) => {
  await button(page, /^Use my own image$/).click();
  const file = page.getByLabel('Image file', { exact: true });
  await expect(file).toBeDisabled();
  await page.getByRole('checkbox', { name: /I made this image/ }).check();
  await file.setInputFiles(fileOf(n));
};
async function profile(request: APIRequestContext, n = 0) {
  const name = unique();
  const r = await request.post('/api/cast/profiles', { data: { name, description: 'A violinist with a red scarf.' } });
  expect(r.status()).toBe(201);
  const { slug } = await r.json();
  for (let i = 1; i <= n; i++) {
    const add = await request.post('/api/cast/references', { multipart: { character: name, file: fileOf(i) } });
    expect(add.status()).toBe(201);
  }
  return { name, slug: slug as string };
}

test.beforeEach(async ({ request }) => {
  await request.post('/__demo/env-reset', { data: { complete: true } });
});

test('saving an image key from Cast leaves first-run video setup available after reload', async ({ page, request }) => {
  await request.post('/__demo/env-reset', { data: { complete: false } });
  const before = await counts(request);
  await page.goto('/');
  await page.getByRole('link', { name: 'Open Cast' }).click();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByLabel('fal.ai key', { exact: true }).fill('mock-cast-only');
  await button(page, /^Save keys$/).click();
  await expect(page.getByText(/Keys saved/)).toBeVisible();
  expect((await get(request, '/api/setup/status')).fal.hasKey).toBe(true);
  await page.reload();
  await page.getByRole('link', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole('link', { name: 'Open Cast' })).toBeVisible();
  expect(await counts(request)).toEqual(before);
});

test('no-key upload and replacement are local, history promotes once, and a stale deletion stops in another tab', async ({ page, request, context }) => {
  await request.post('/__demo/env-reset', { data: { complete: false } });
  expect((await get(request, '/api/setup/status')).complete).toBe(false);
  const before = await counts(request);
  // The demo always has both mock keys. Hide them only from this browser.
  await page.route('**/api/cast/image-models', async (route) => {
    const catalog = await (await route.fetch()).json();
    await route.fulfill({ json: { ...catalog, keys: { fal: false, segmind: false }, models: catalog.models.map((m: object) => ({ ...m, available: false })) } });
  });
  const uploads: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/uploads')) uploads.push(r.method()); });
  const name = unique();
  const slug = name.toLowerCase().replace(' ', '-');
  await page.goto('/cast/new');
  await expect(page).toHaveURL(/\/cast\/new$/);
  await page.getByLabel(/^name/i).fill(name);
  await choose(page, 1);
  await expect(button(page, /Use my image as the look/)).toBeEnabled();
  await expect(button(page, /^(Generate|Make a clean)/)).toHaveCount(0);
  expect(uploads).toEqual([]);
  await button(page, /^Use my image as the look/).click();
  await expect(page).toHaveURL(/\/cast\/drafts\//);
  const id = currentId(page);
  await button(page, /^Profile view/).click();
  for (const n of [2, 3]) {
    await choose(page, n);
    await button(page, /^Use this image$/).click();
    await expect.poll(async () => (await draft(request, id)).selection.views).toEqual(['i00' + n]);
    await expect(button(page, /^Profile view/).locator('img')).toHaveAttribute('src', new RegExp('i00' + n + '\\.png$'));
  }
  expect(uploads).toEqual(['POST', 'POST', 'POST']);
  await step(page, 'Save').click();
  await button(page, /^Save character/).click();
  await expect(page).toHaveURL(new RegExp('/cast/' + slug + '\\?welcome=1'));
  expect(digest(readFileSync(reference(slug + '-01.png')))).toBe(digest(fileOf(1).buffer));
  expect(digest(readFileSync(reference(slug + '-02.png')))).toBe(digest(fileOf(3).buffer));
  const h = await history(request, slug);
  expect([h.draftImages, h.uploads, h.unused]).toEqual([3, 3, 1]);
  const other = await context.newPage();
  await other.goto('/cast');
  await button(other, new RegExp('Delete ' + name)).click();
  const dialog = other.getByRole('dialog');
  await expect(dialog).toContainText('3 uploads');
  await expect(dialog.getByRole('button', { name: 'Delete character' })).toBeEnabled();
  await button(page, /^Studio history/).click();
  const openImage = button(page, /^View Original upload/).first();
  await openImage.click();
  const viewer = page.getByRole('dialog', { name: 'Full-size image' });
  const first = await viewer.getByRole('img').getAttribute('src');
  await page.keyboard.press('ArrowRight');
  await expect(viewer.getByRole('img')).not.toHaveAttribute('src', first!);
  for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    await expect(viewer.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(openImage).toBeFocused();
  // Simulate a lost response AFTER the append was accepted.
  await page.route('**/api/cast/profiles/*/references', async (route) => {
    expect((await route.fetch()).status()).toBe(201);
    await route.abort();
  }, { times: 1 });
  await button(page, /^Add to references/).click();
  await expect(button(page, /^Add to references/)).toHaveCount(0);
  expect(digest(readFileSync(reference(slug + '-03.png')))).toBe(digest(fileOf(2).buffer));
  await expect(dialog.getByRole('button', { name: 'Delete character' })).toBeDisabled();
  await expect(dialog).toContainText('This character changed');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await expect(button(page, /^Studio history/)).toHaveAttribute('aria-expanded', 'true');
  await button(other, new RegExp('Delete ' + name)).click();
  await dialog.getByLabel(/Also delete its 3 reference images/).check();
  await dialog.getByRole('button', { name: 'Delete character' }).click();
  await expect(other.getByRole('article').filter({ hasText: name })).toHaveCount(0);
  await expect(page.getByText('No such character')).toBeVisible();
  expect(existsSync(path.join(cast, 'elements/studio/drafts', id))).toBe(false);
  expect(existsSync(reference(slug + '-03.png'))).toBe(false);
  expect(await counts(request)).toEqual(before);
});

test('one existing session across two tabs, the chosen input reaches the mock and append preserves all old bytes', async ({ page, context, request }) => {
  const { name, slug } = await profile(request, 2);
  const before = await counts(request);
  const profileFile = path.join(cast, 'profiles', slug + '.md');
  const intact = () => [profileFile, reference(slug + '-01.png'), reference(slug + '-02.png')].map((f) => digest(readFileSync(f)));
  const hashes = intact();
  await page.goto('/cast/' + slug);
  await page.getByRole('link', { name: 'Generate', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'More views of ' + name })).toBeVisible();
  const source = page.getByRole('radio', { name: slug + '-02' });
  await source.click();
  await expect(source).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: 'Anime', exact: true }).click();
  const second = await context.newPage();
  await second.goto('/cast/' + slug + '/generate');
  await expect(second.getByRole('radio', { name: slug + '-02' })).toHaveAttribute('aria-checked', 'true');
  await expect(second.getByRole('radio', { name: 'Anime', exact: true })).toHaveAttribute('aria-checked', 'true');
  const opened = await history(request, slug);
  expect(opened.drafts.length).toBe(1);
  const id = opened.drafts[0]!.id;
  await second.goto('/cast');
  await button(page, /^Profile view/).click();
  await button(page, /^Generate this view/).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue' }).click();
  const add = button(page, new RegExp('^Add 1 view to ' + name));
  await expect(add).toBeEnabled({ timeout: 60000 });
  await expect(second.getByRole('article').filter({ hasText: name })).toContainText('1 view waiting');
  expect((await get(request, '/__demo/image-requests')).fal.at(-1).inputs).toEqual([hashes[2]]);
  const bytes = await (await request.get((await draft(request, id)).images.at(-1)!.url!)).body();
  await page.route('**/api/cast/drafts/*/commit', async (route) => {
    expect((await route.fetch()).status()).toBe(201);
    await route.abort();
  }, { times: 1 });
  await add.click();
  await expect(page).toHaveURL(new RegExp('/cast/' + slug + '$'));
  expect(intact()).toEqual(hashes);
  expect(digest(readFileSync(reference(slug + '-03.png')))).toEqual(digest(bytes));
  expect(existsSync(reference(slug + '-04.png'))).toBe(false);
  await expect(second.getByRole('article').filter({ hasText: name })).not.toContainText('waiting');
  await page.getByRole('link', { name: 'Generate', exact: true }).click();
  await expect(source).toHaveAttribute('aria-checked', 'true');
  await expect(button(page, /^Change style/)).toBeVisible();
  await expect(button(page, /^Profile view/)).toHaveCount(0);
  await expect(button(page, /^Generate 2 views/)).toBeEnabled();
  expect(await counts(request)).toEqual({ ...before, images: { ...before.images, fal: before.images.fal + 1 } });
});

test('the first image uses Look and Views, and six references leave just one place', async ({ page, request }) => {
  const before = await counts(request);
  const { slug } = await profile(request);
  await page.goto('/cast/' + slug + '/generate');
  await expect(page.getByLabel('Who are they?')).toHaveValue('A violinist with a red scarf.');
  await expect(page.getByRole('navigation', { name: 'Character steps' }).getByRole('button')).toHaveCount(2);
  await choose(page, 1);
  await button(page, /Use my image as the look/).click();
  await button(page, /^Add 1 view/).click();
  await expect(page).toHaveURL(new RegExp('/cast/' + slug + '$'));
  expect(digest(readFileSync(reference(slug + '-01.png')))).toBe(digest(fileOf(1).buffer));
  const other = await profile(request, 6);
  await page.goto('/cast/' + other.slug + '/generate');
  await expect(button(page, /^Generate 1 view/)).toBeEnabled();
  await button(page, /^Three-quarter view/).click();
  await choose(page, 7);
  await button(page, /^Use this image$/).click();
  await button(page, /^Add 1 view/).click();
  await expect(button(page, /^Generate$/)).toBeDisabled();
  expect(digest(readFileSync(reference(other.slug + '-07.png')))).toBe(digest(fileOf(7).buffer));
  expect(await counts(request)).toEqual(before);
});

test('a new picture reusing a filename replaces its pixels in the editor, viewer and open Cast tab', async ({ page, request, context }) => {
  const before = await counts(request);
  const { name, slug } = await profile(request, 1);
  const other = await context.newPage();
  await other.goto('/cast');
  const card = other.getByRole('article').filter({ hasText: name });
  const avatar = card.locator('img').first();
  const view = button(page, new RegExp('^View .*' + slug + '-01[.]png$'));
  // Check the real decoded picture. A count, alt text or matching pathname can all be right
  // while Chromium is still displaying the previous file from its image cache.
  const green = (image: Locator) => image.evaluate(async (element: HTMLImageElement) => {
    await element.decode();
    const canvas = document.createElement('canvas').getContext('2d')!;
    canvas.drawImage(element, 0, 0);
    return canvas.getImageData(0, 0, 1, 1).data[1];
  });
  await page.goto('/cast/' + slug);
  await expect.poll(() => green(avatar)).toBe(35);
  await expect.poll(() => green(view.locator('img'))).toBe(35);
  await button(page, new RegExp('^Unlink .*' + slug + '-01[.]png$')).click();
  await expect(view).toHaveCount(0);
  await expect(card).toContainText('no refs');
  await page.getByLabel('Upload reference images').setInputFiles(fileOf(2));
  await expect(view).toBeVisible();
  await expect.poll(() => green(view.locator('img'))).toBe(70);
  await view.click();
  await expect.poll(() => green(page.getByRole('dialog').getByRole('img'))).toBe(70);
  await expect.poll(() => green(avatar)).toBe(70);
  expect(await counts(request)).toEqual(before);
});
