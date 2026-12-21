// The creator page rendered inside the routes it lives among, so a spec sees where the person really
// ends up (/cast, /cast/drafts/:id, /cast/:slug?welcome=1) and judges the page by what it shows and
// what it sends — never by which component drew it.
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType, useParams } from 'react-router-dom';
import { ToastProvider } from '../components/ui/Toast';
import CastCreatorPage from '../pages/CastCreator';

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="location" data-how={useNavigationType()}>{pathname}{search}</output>;
}
function CharacterProbe() {
  const { slug } = useParams();
  return <h1>character page {slug}</h1>;
}

export function renderCreator(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <LocationProbe />
          <Routes>
            <Route path="/cast" element={<h1>cast index</h1>} />
            <Route path="/cast/new" element={<CastCreatorPage />} />
            <Route path="/cast/new/blank" element={<h1>blank character form</h1>} />
            <Route path="/cast/drafts/:id" element={<CastCreatorPage />} />
            <Route path="/cast/:slug/generate" element={<CastCreatorPage />} />
            <Route path="/cast/:slug" element={<CharacterProbe />} />
            <Route path="/settings" element={<h1>settings</h1>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/** Where the person is now, query included. */
export const here = () => screen.getByTestId('location').textContent ?? '';
/** How they got there: 'PUSH', 'REPLACE' (Back skips the page before) or 'POP'. */
export const cameBy = () => screen.getByTestId('location').dataset.how;
export const arrivedAt = (path: string | RegExp) => waitFor(() => {
  if (typeof path === 'string') expect(here()).toBe(path); else expect(here()).toMatch(path);
});

/** The step's own heading, which takes focus on every step change (ux-spec §8). */
export const STEP_HEADING = { describe: 'Describe them', look: 'Pick a look', views: 'Reference views', profile: 'Profile', save: 'Save to your cast' } as const;
export const stepHeading = (step: keyof typeof STEP_HEADING) => screen.findByRole('heading', { level: 2, name: STEP_HEADING[step] });
export const focusedOnStep = (step: keyof typeof STEP_HEADING) => waitFor(() => {
  expect(document.activeElement?.tagName).toBe('H2');
  expect(document.activeElement).toHaveTextContent(STEP_HEADING[step]);
});

export const steps = () => screen.getByRole('navigation', { name: 'Character steps' });
export const stepButton = (label: string) => within(steps()).getByRole('button', { name: new RegExp(`\\b${label}\\b`) });
/** The rail at the side of every step: what this character is so far, and the one free way forward.
 *  Every query of the forward button goes through it — the small-screen copy of the button lives in
 *  the main column, and only CSS hides one of the two. */
export const rail = () => screen.getByRole('complementary', { name: 'Character so far' });
export const railButton = (name: RegExp) => within(rail()).getByRole('button', { name });
/** A paid button that is ready to be clicked at this price. */
export const pricedButton = async (name: RegExp, price: string) => {
  let button!: HTMLElement;
  await waitFor(() => {
    button = screen.getByRole('button', { name });
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent(price);
  });
  return button;
};
