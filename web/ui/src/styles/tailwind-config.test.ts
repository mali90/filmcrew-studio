// The colour classes, compiled by Tailwind with this app's own config. A token is a var(), and Tailwind puts an
// alpha only into a colour it can read: a /NN step it has no name for compiles to NO rule, and nothing says so.
// The bars that stick to the top of a page had no background for exactly that reason.
//
// SPEC: every token class with a step that the sources use compiles to a rule · every token (and `current`) takes
// one · without one a class is the plain variable and nothing more, so the translucent tokens keep their look
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwindcss, { type Config } from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import config from '../../tailwind.config.js';

/** The rules these classes compile to: each selector as the class is written → its declarations. */
async function compiled(classes: string[]): Promise<Record<string, string>> {
  const { root } = await postcss([tailwindcss({ ...config, content: [{ raw: classes.join(' ') }] } as unknown as Config)]).process('@tailwind utilities', { from: undefined });
  const rules: Record<string, string> = {};
  root.walkRules((rule) => { rules[rule.selector.replaceAll('\\', '')] = rule.nodes.join('; '); });
  return rules;
}

/** Every token as its classes name it ("surface-0", "ink", "ink-muted"), with its value. */
const named = (colors: object, prefix = ''): [string, string][] => Object.entries(colors).flatMap(([key, value]) => {
  const name = key === 'DEFAULT' ? prefix : `${prefix && `${prefix}-`}${key}`;
  return typeof value === 'string' ? [[name, value]] : named(value, name);
});
const TOKENS = named(config.theme.extend.colors).filter(([name]) => !name.includes('/'));

describe('tailwind.config — a step on a token', () => {
  it('every one the sources use compiles to a rule', async () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(tsx?|css)$/.test(f) && !/\.test\./.test(f));
    const step = new RegExp(`-(current|${TOKENS.map(([name]) => name).join('|')})/(\\d+|\\[.+\\])$`);
    const used = [...new Set(files.flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split(/[\s"'`;]+/)).filter((word) => step.test(word)))];
    expect(used, 'the scan finds the ones that are there').toEqual(expect.arrayContaining(['bg-surface-0/90', 'border-current/20']));

    const selectors = Object.keys(await compiled(used));
    expect(used.filter((cls) => !selectors.some((s) => s.includes(`.${cls}`))), 'these paint nothing').toEqual([]);
  });

  it('every token takes one, and so does the text\'s own colour', async () => {
    expect(TOKENS).toContainEqual(['current', 'currentColor']);
    const half = await compiled(TOKENS.map(([name]) => `bg-${name}/50`));
    expect(half).toEqual(Object.fromEntries(TOKENS.map(([name, value]) => [`.bg-${name}/50`, `background-color: color-mix(in srgb, ${value} 50%, transparent)`])));
  });

  it('without one, a class is the plain variable', async () => {
    expect(await compiled(['bg-surface-0', 'text-ink', 'border-line'])).toEqual({
      '.bg-surface-0': 'background-color: var(--surface-0)', '.text-ink': 'color: var(--ink)', '.border-line': 'border-color: var(--line)',
    });
    const plain = await compiled(TOKENS.map(([name]) => `bg-${name}`));
    expect(plain).toEqual(Object.fromEntries(TOKENS.map(([name, value]) => [`.bg-${name}`, `background-color: ${value}`])));
  });
});
