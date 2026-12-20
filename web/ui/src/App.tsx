import { Routes, Route, Navigate, useMatch, useSearchParams } from 'react-router-dom';
import { Shell } from './components/shell/Shell';
import { useSetupGate } from './hooks/useSetupGate';
import HomePage from './pages/Home';
import RunPage from './pages/Run';
import LibraryPage from './pages/Library';
import CastPage from './pages/Cast';
import CastCreatorPage from './pages/CastCreator';
import CharacterPage from './pages/Character';
import EnvironmentPage from './pages/Environment';
import SettingsPage from './pages/Settings';
import SetupPage from './pages/Setup';
import { ToastProvider } from './components/ui/Toast';
import { useCastToasts } from './hooks/useCastToasts';
import { useNotifications } from './hooks/useNotifications';

export default function App() {
  const gate = useSetupGate();
  const cast = useMatch('/cast/*');
  const settings = useMatch('/settings');
  useNotifications();

  if (gate.loading) return null; // sub-400ms: no loading state, no flash
  // Uploading pictures, editing a character and adding keys do not require
  // video setup. Keep the first-run gate on all other pages and failed reads.
  const local = gate.status?.complete === false && (cast || settings);
  if (!gate.complete && !local) {
    return (
      <ToastProvider>
        <Routes>
          <Route path="/setup" element={<SetupPage />} />
          <Route path="*" element={<Navigate to="/setup" replace />} />
        </Routes>
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <CastToasts />
      <Routes>
        <Route element={<Shell />}>
          <Route path="/" element={<HomePage />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/runs/:id" element={<RunPage />} />
          <Route path="/cast" element={<CastPage />} />
          {/* Two segments keep a draft and the bare form clear of /cast/:slug; /cast/new itself is why
              no character may be called "new". */}
          <Route path="/cast/new" element={<CastCreatorPage />} />
          <Route path="/cast/new/blank" element={<CharacterPage />} />
          {/* These routes tie on specificity. Drafts is a valid character name,
              and "generate" cannot be a draft id. */}
          <Route path="/cast/:slug/generate" element={<CastCreatorPage />} />
          <Route path="/cast/drafts/:id" element={<CastCreatorPage />} />
          <Route path="/cast/:slug" element={<CharacterPage />} />
          {/* Environment editor lives outside the /cast/* routes so it never shadows /cast/:slug. */}
          <Route path="/environments/new" element={<EnvironmentPage />} />
          <Route path="/environments/:slug" element={<EnvironmentPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
        <Route path="/setup" element={<SetupWhenComplete />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ToastProvider>
  );
}

/** Inside the provider it speaks through, outside the routes: it has to outlive whichever page is open. */
function CastToasts() {
  useCastToasts();
  return null;
}

// Once setup is complete, finishing the wizard flips the gate and this route swaps in — landing
// the user on Home without SetupPage having to navigate across the remount. Re-running the wizard
// on purpose stays possible via /setup?rerun=1.
function SetupWhenComplete() {
  const [params] = useSearchParams();
  return params.get('rerun') ? <SetupPage /> : <Navigate to="/" replace />;
}
