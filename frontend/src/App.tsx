import { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, NavLink, Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import Dashboard from './pages/Dashboard';
import ProjectsOverview from './pages/ProjectsOverview';
import ProjectDetail from './pages/ProjectDetail';
import ProjectCreatePage from './pages/ProjectCreatePage';
import CustomersOverview from './pages/CustomersOverview';
import CustomerDetail from './pages/CustomerDetail';
import CustomerCreatePage from './pages/CustomerCreatePage';
import CustomerEditPage from './pages/CustomerEditPage';
import CustomerProjectLinkCreatePage from './pages/CustomerProjectLinkCreatePage';
import CustomerProjectLinkEditPage from './pages/CustomerProjectLinkEditPage';
import ContactCreatePage from './pages/ContactCreatePage';
import ContactEditPage from './pages/ContactEditPage';
import ProjectSettings from './pages/ProjectSettings';
import TagManagement from './pages/TagManagement';
import ResearchOverview from './pages/ResearchOverview';
import ResearchDetailPage from './pages/ResearchDetailPage';
import ResearchPage from './pages/ResearchPage';
import ResearchTopicPage from './pages/ResearchTopicPage';
import StacksOverview from './pages/StacksOverview';
import StackDetailPage from './pages/StackDetailPage';
import QuestionsOverview from './pages/QuestionsOverview';
import GlobalLogsView from './pages/GlobalLogsView';
import TodoDetailPage from './pages/TodoDetailPage';
import TodoCreatePage from './pages/TodoCreatePage';
import MilestoneCreatePage from './pages/MilestoneCreatePage';
import MilestoneDetailPage from './pages/MilestoneDetailPage';
import EnvironmentCreatePage from './pages/EnvironmentCreatePage';
import SecretCreatePage from './pages/SecretCreatePage';
import RecurringTaskCreatePage from './pages/RecurringTaskCreatePage';
import RecurringTaskDetailPage from './pages/RecurringTaskDetailPage';
import RecurringTasksPage from './pages/RecurringTasksPage';
import WorkflowsListPage from './pages/WorkflowsListPage';
import WorkflowEditorPage from './pages/WorkflowEditorPage';
import Docs from './pages/Docs';
import Settings from './pages/Settings';
import Login from './pages/Login';
import OAuthConsent from './pages/OAuthConsent';
import OpenEntityPage from './pages/OpenEntityPage';
import Profile from './pages/Profile';
import NotificationBell from './components/NotificationBell';
import ConnectionStatus from './components/ConnectionStatus';
import GlobalSearch from './components/GlobalSearch';
import { ToastProvider } from './components/ToastProvider';
import { LoadingText } from './components/ui/LoadingSpinner';
import { AuthProvider } from './hooks/AuthProvider';
import { useAuth } from './hooks/useAuth';
import { configureAuth, api } from './api/client';
import { parseJsonResponse } from './api/http-boundary';
import { isRecord } from './lib/narrow';
import { wsEventBus } from './api/wsEventBus';
import ParticleBackground from './components/ParticleBackground';
import QuestionDialog from './components/QuestionDialog';
import ChatDock from './components/ChatDock';
import NotepadDock from './notepad/NotepadDock';
import SshDock from './components/ssh/SshDock';

const IdePage = lazy(() => import('./ide/IdePage'));

function NotFound() {
  const { t } = useTranslation();
  return (
    <div className="text-center py-20">
      <h1 className="text-4xl font-bold text-gray-500 mb-4">404</h1>
      <p className="text-gray-400 mb-6">{t('common.pageNotFound')}</p>
      <Link to="/" className="text-cyan-400 hover:text-blue-300">
        {t('nav.dashboard')}
      </Link>
    </div>
  );
}

function UserMenu() {
  const { t } = useTranslation();
  const { authEnabled, user, logout } = useAuth();
  if (!authEnabled) return null;

  return (
    <div className="flex items-center gap-2">
      <NavLink
        to="/profile"
        className={({ isActive }) =>
          `text-sm transition-colors ${isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'}`
        }
        title={t('nav.profile')}
      >
        {user?.username || t('nav.profile')}
      </NavLink>
      <button
        type="button"
        onClick={() => {
          void logout();
        }}
        className="text-sm text-gray-500 hover:text-gray-300 transition-colors"
        title={t('nav.logout')}
      >
        {t('nav.logout')}
      </button>
    </div>
  );
}

function AuthGate({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, authEnabled, loading, getAccessToken, applyAccessToken, logout } = useAuth();

  useEffect(() => {
    const REFRESH_TOKEN_KEY = 'devgrimoire_refresh_token';
    configureAuth(
      getAccessToken,
      async () => {
        const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
        if (!refreshToken) return false;
        try {
          const res = await fetch('/api/auth/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken }),
          });
          if (!res.ok) return false;
          const data = await parseJsonResponse<unknown>(res);
          // Ohne die Prüfung landete bei einer Antwort ohne `refreshToken`
          // der String "undefined" im localStorage — der nächste Refresh
          // schickte ihn mit und schlug dauerhaft fehl.
          if (
            !isRecord(data) ||
            typeof data.refreshToken !== 'string' ||
            typeof data.accessToken !== 'string'
          ) {
            return false;
          }
          localStorage.setItem(REFRESH_TOKEN_KEY, data.refreshToken);
          // Das Access-Token wurde bisher verworfen: `accessTokenRef` im
          // Provider blieb auf dem abgelaufenen Wert, und der 401-Retry in
          // `api/client.ts` wiederholte mit genau demselben toten Token.
          applyAccessToken(data.accessToken);
          return true;
        } catch {
          return false;
        }
      },
      // M-34: Refresh gescheitert -> abmelden, statt den Nutzer mit lauter
      // 401-Fehlern auf der Seite stehen zu lassen. Die Login-Seite übernimmt.
      () => { void logout(); },
    );
  }, [getAccessToken, applyAccessToken, logout]);

  useEffect(() => {
    if (authEnabled === null) return;
    if (authEnabled && !isAuthenticated) {
      wsEventBus.stop();
      return;
    }
    wsEventBus.start(getAccessToken, !!authEnabled);
  }, [authEnabled, isAuthenticated, getAccessToken]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <LoadingText />
      </div>
    );
  }

  if (authEnabled && !isAuthenticated) {
    return <Login />;
  }

  return <>{children}</>;
}

function AppShell() {
  const { t } = useTranslation();
  const { user, authEnabled } = useAuth();
  const isAdmin = authEnabled && user?.role === 'admin';
  // Das Menü gehört zu genau einer Route: sobald sich der Pfad ändert, ist es
  // wieder zu. Vorher kopierte ein Effect `false` in den State — dieselbe
  // Information, nur einen Render später und mit einem zusätzlichen Rendern.
  const [menuOpenPath, setMenuOpenPath] = useState<string | null>(null);
  const [isSlaveMode, setIsSlaveMode] = useState(false);
  const location = useLocation();
  const mobileMenuOpen = menuOpenPath === location.pathname;
  const closeMobileMenu = () => setMenuOpenPath(null);

  // Check replication role
  useEffect(() => {
    api.replication.getStatus()
      .then((s) => setIsSlaveMode(s.role === 'slave'))
      .catch(() => {});
  }, []);

  return (
    <div className="min-h-screen flex flex-col relative">
      <ParticleBackground />
      <QuestionDialog />
      {isSlaveMode && (
        <div className="bg-amber-900/60 border-b border-amber-700 px-4 py-1.5 text-center text-xs text-amber-200 relative z-40">
          {t('replication.slaveBanner')}
        </div>
      )}
      <header className="bg-gray-900/95 border-b border-gray-800 px-4 sm:px-6 py-3 sm:py-4 grimoire-header relative z-30" style={{ paddingTop: 'max(0.75rem, var(--sat))', paddingLeft: 'max(1rem, var(--sal))', paddingRight: 'max(1rem, var(--sar))' }}>
        <div className="flex items-center gap-3 sm:gap-6">
          {/* Hamburger button - mobile only */}
          <button
            type="button"
            onClick={() => setMenuOpenPath(mobileMenuOpen ? null : location.pathname)}
            className="md:hidden text-gray-400 hover:text-gray-200 p-1.5 -ml-1"
            aria-label="Menu"
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5">
              {mobileMenuOpen ? (
                <><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>
              ) : (
                <><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="18" x2="21" y2="18" /></>
              )}
            </svg>
          </button>

          <NavLink to="/" className="flex items-center gap-2 shrink-0" onClick={closeMobileMenu}>
            <img src="/logo.png" alt="DevGrimoire" className="h-7 sm:h-8" />
            <span className="text-lg sm:text-xl font-bold text-white tracking-tight font-grimoire">DevGrimoire</span>
          </NavLink>

          {/* Desktop nav */}
          <nav className="hidden md:flex gap-4 text-sm">
            <NavLink
              to="/"
              end
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.dashboard')}
            </NavLink>
            <NavLink
              to="/projects"
              end
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.projects')}
            </NavLink>
            <NavLink
              to="/customers"
              end
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.customers')}
            </NavLink>
            <NavLink
              to="/recurring-tasks"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.recurringTasks')}
            </NavLink>
            <NavLink
              to="/workflows"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.workflows')}
            </NavLink>
            <NavLink
              to="/research"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.research')}
            </NavLink>
            <NavLink
              to="/stacks"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.stacks')}
            </NavLink>
            <NavLink
              to="/questions"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.questions')}
            </NavLink>
            {isAdmin && (
              <NavLink
                to="/logs"
                className={({ isActive }) =>
                  isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
                }
              >
                {t('nav.logs')}
              </NavLink>
            )}
            <NavLink
              to="/docs"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.docs')}
            </NavLink>
            <NavLink
              to="/settings"
              className={({ isActive }) =>
                isActive ? 'text-cyan-400' : 'text-gray-400 hover:text-gray-200'
              }
            >
              {t('nav.settings')}
            </NavLink>
          </nav>

          <div className="ml-auto flex items-center gap-3">
            <GlobalSearch />
            <ConnectionStatus />
            <NotificationBell />
            <UserMenu />
          </div>
        </div>

        {/* Mobile nav drawer */}
        {mobileMenuOpen && (
          <nav className="md:hidden border-t border-gray-800 mt-3 pt-3 pb-1 flex flex-col gap-1">
            <NavLink
              to="/"
              end
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.dashboard')}
            </NavLink>
            <NavLink
              to="/projects"
              end
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.projects')}
            </NavLink>
            <NavLink
              to="/customers"
              end
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.customers')}
            </NavLink>
            <NavLink
              to="/recurring-tasks"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.recurringTasks')}
            </NavLink>
            <NavLink
              to="/workflows"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.workflows')}
            </NavLink>
            <NavLink
              to="/research"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.research')}
            </NavLink>
            <NavLink
              to="/stacks"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.stacks')}
            </NavLink>
            <NavLink
              to="/questions"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.questions')}
            </NavLink>
            {isAdmin && (
              <NavLink
                to="/logs"
                onClick={closeMobileMenu}
                className={({ isActive }) =>
                  `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
                }
              >
                {t('nav.logs')}
              </NavLink>
            )}
            <NavLink
              to="/docs"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.docs')}
            </NavLink>
            <NavLink
              to="/settings"
              onClick={closeMobileMenu}
              className={({ isActive }) =>
                `px-3 py-2.5 rounded-lg text-sm transition-colors ${isActive ? 'text-cyan-400 bg-gray-800' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/50'}`
              }
            >
              {t('nav.settings')}
            </NavLink>
          </nav>
        )}
      </header>
      <main className="flex-1 w-full px-4 sm:px-6 py-4 sm:py-8 relative z-10" style={{ paddingBottom: 'max(1rem, var(--sab))', paddingLeft: 'max(1rem, var(--sal))', paddingRight: 'max(1rem, var(--sar))' }}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/projects" element={<ProjectsOverview />} />
          <Route path="/projects/new" element={<ProjectCreatePage />} />
          <Route path="/projects/tags" element={<TagManagement />} />
          <Route path="/research" element={<ResearchPage />} />
          <Route path="/research/topics" element={<ResearchOverview />} />
          <Route path="/research/topics/:id" element={<ResearchTopicPage />} />
          <Route path="/research/:id" element={<ResearchDetailPage />} />
          <Route path="/stacks" element={<StacksOverview />} />
          <Route path="/stacks/:id" element={<StackDetailPage />} />
          <Route path="/questions" element={<QuestionsOverview />} />
          <Route path="/logs" element={<GlobalLogsView />} />
          <Route path="/projects/:id" element={<ProjectDetail />} />
          <Route path="/customers" element={<CustomersOverview />} />
          <Route path="/customers/new" element={<CustomerCreatePage />} />
          <Route path="/customers/:id" element={<CustomerDetail />} />
          <Route path="/customers/:id/edit" element={<CustomerEditPage />} />
          <Route path="/customers/:id/links/new" element={<CustomerProjectLinkCreatePage />} />
          <Route path="/customers/:id/links/:linkId/edit" element={<CustomerProjectLinkEditPage />} />
          <Route path="/customers/:id/contacts/new" element={<ContactCreatePage />} />
          <Route path="/customers/:id/contacts/:contactId/edit" element={<ContactEditPage />} />
          <Route path="/customers/:id/todos/new" element={<TodoCreatePage />} />
          <Route path="/customers/:id/todos/:todoId" element={<TodoDetailPage />} />
          <Route path="/customers/:id/recurring-tasks/new" element={<RecurringTaskCreatePage />} />
          <Route path="/customers/:id/recurring-tasks/:recurringTaskId" element={<RecurringTaskDetailPage />} />
          <Route path="/customers/:id/environments/new" element={<EnvironmentCreatePage />} />
          <Route path="/customers/:id/secrets/new" element={<SecretCreatePage />} />
          <Route path="/projects/:id/todos/new" element={<TodoCreatePage />} />
          <Route path="/projects/:id/todos/:todoId" element={<TodoDetailPage />} />
          <Route path="/projects/:id/milestones/new" element={<MilestoneCreatePage />} />
          <Route path="/projects/:id/milestones/:milestoneId" element={<MilestoneDetailPage />} />
          <Route path="/projects/:id/environments/new" element={<EnvironmentCreatePage />} />
          <Route path="/projects/:id/secrets/new" element={<SecretCreatePage />} />
          <Route path="/projects/:id/recurring-tasks/new" element={<RecurringTaskCreatePage />} />
          <Route path="/projects/:id/recurring-tasks/:recurringTaskId" element={<RecurringTaskDetailPage />} />
          <Route path="/recurring-tasks" element={<RecurringTasksPage />} />
          <Route path="/recurring-tasks/new" element={<RecurringTaskCreatePage />} />
          <Route path="/recurring-tasks/:recurringTaskId" element={<RecurringTaskDetailPage />} />
          <Route path="/workflows" element={<WorkflowsListPage />} />
          <Route path="/workflows/:id" element={<WorkflowEditorPage />} />
          <Route path="/projects/:id/settings" element={<ProjectSettings />} />
          <Route path="/open/:entity/:id" element={<OpenEntityPage />} />
          <Route path="/oauth/consent" element={<OAuthConsent />} />
          <Route path="/profile" element={<Profile />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <SshDock />
      <ChatDock />
      <NotepadDock />
    </div>
  );
}

/** The IDE gets the whole window: no nav, no docks. It still sits behind the auth gate. */
function AppRoutes() {
  const { pathname } = useLocation();
  if (pathname.startsWith('/ide/')) {
    return (
      <Routes>
        <Route
          path="/ide/:workspaceId"
          element={
            <Suspense fallback={<div className="min-h-screen bg-gray-900" />}>
              <IdePage />
            </Suspense>
          }
        />
      </Routes>
    );
  }
  return <AppShell />;
}

function App() {
  return (
    <AuthProvider>
      <ToastProvider>
        <AuthGate>
          <AppRoutes />
        </AuthGate>
      </ToastProvider>
    </AuthProvider>
  );
}

export default App;
