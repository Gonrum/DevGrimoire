import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useParams, Link, Navigate, useSearchParams } from 'react-router-dom';
import { Menu, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, Project, Todo, Session, Knowledge, ChangelogEntry, Milestone, Activity, ResearchEntry, Environment, SecretListItem, SchemaObject, Dependency, Feature, Manual, RecurringTask, Snippet, Attachment, LogStats, Release, Workspace } from '../api/client';
import TodoBoard from '../components/TodoBoard';
import PendingQuestionsWidget from '../components/dashboard/PendingQuestionsWidget';
import SessionList from '../components/SessionList';
import KnowledgeList from '../components/KnowledgeList';
import ChangelogList from '../components/ChangelogList';
import MilestoneList from '../components/MilestoneList';
import ActivityList from '../components/ActivityList';
import EnvironmentList, { SecretsList } from '../components/EnvironmentList';
import ManualView from '../components/ManualView';
import ResearchList from '../components/ResearchList';
import SchemaList from '../components/SchemaList';
import DependencyList from '../components/DependencyList';
import FeatureList from '../components/FeatureList';
import HarnessView from '../components/HarnessView';
import { harnessSectionCount } from '../lib/harness';
import CommitList from '../components/CommitList';
import RecurringTaskList from '../components/RecurringTaskList';
import SnippetList from '../components/SnippetList';
import WorkspaceList from '../components/WorkspaceList';
import AttachmentList from '../components/AttachmentList';
import LogList from '../components/LogList';
import ReleaseList from '../components/ReleaseList';
import DocsHealthList from '../components/DocsHealthList';
import KnowledgeGraphView from '../components/knowledge-graph/KnowledgeGraphView';
import OracleView from '../components/OracleView';
import { useProjectEvents, ProjectChangeEvent } from '../hooks/useProjectEvents';
import type { ProjectEventEntity } from '../api/wsEventBus';
import { LoadingText } from '../components/ui/LoadingSpinner';
import ProjectTabShell from '../components/ui/ProjectTabShell';
import { WorkflowProjectTab } from '../components/workflows/WorkflowProjectTab';
import { workflowsApi } from '../api/workflows';
import SshConnectionsTab from '../components/ssh/SshConnectionsTab';
import { KubeClustersTab } from '../components/kube/KubeClustersTab';
import ProjectHeader from '../components/projects/ProjectHeader';
import HttpRequestsTab from '../components/HttpRequestsTab';
import ProjectOverview from '../components/projects/overview/ProjectOverview';
import { isTab, type Tab } from '../components/projects/tabs';
import ProjectAreaNav from '../components/projects/ProjectAreaNav';
import ProjectAreaHeader from '../components/projects/ProjectAreaHeader';
import { AREA_LABEL_KEY, TAB_DESC_KEY, projectAvailableTabs, rememberAreaTab, translateTabLabels } from '../components/projects/areas';
import { areaOfTab, effectiveTab, isGroupArea } from '../lib/project-areas';
import { errorMessage } from '../lib/narrow';

/**
 * Hintergrund-Aktualisierung: SSE-Refetch oder das `onUpdate` eines Kindes.
 *
 * Ein Fehlschlag darf hier weder die bereits gerenderte Seite durch eine
 * Fehlerbox ersetzen (der Nutzer hat gerade etwas anderes getan) noch eine
 * unbehandelte Rejection erzeugen — genau das war vorher der Fall, ein Teil
 * dieser Aufrufe hatte gar kein `catch`.
 */
function backgroundRefresh(p: Promise<unknown>): void {
  void p.catch(() => undefined);
}

export default function ProjectDetail() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const [project, setProject] = useState<Project | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [knowledge, setKnowledge] = useState<Knowledge[]>([]);
  const [changelog, setChangelog] = useState<ChangelogEntry[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [research, setResearch] = useState<ResearchEntry[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [secrets, setSecrets] = useState<SecretListItem[]>([]);
  // Side-loaded counts start `undefined` (= unknown): an unknown count never
  // moves its sidebar entry under "more", so the sidebar does not jump.
  const [httpRequestCount, setHttpRequestCount] = useState<number | undefined>(undefined);
  const [sshCount, setSshCount] = useState<number | undefined>(undefined);
  const [workflowCount, setWorkflowCount] = useState<number | undefined>(undefined);
  const [schemas, setSchemas] = useState<SchemaObject[]>([]);
  const [dependencies, setDependencies] = useState<Dependency[]>([]);
  const [features, setFeatures] = useState<Feature[]>([]);
  const [manuals, setManuals] = useState<Manual[]>([]);
  // Zählt die Abschnitte der EIGENEN Ebene — die Entsprechung zum früheren
  // "wie viele Soul-Felder sind hier gefüllt". Geerbtes zählt nicht mit,
  // sonst zeigte jedes Projekt dieselbe Zahl.
  const [harnessSections, setHarnessSections] = useState(0);
  const [recurringTasks, setRecurringTasks] = useState<RecurringTask[]>([]);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [commitCount, setCommitCount] = useState(0);
  const [storageEnabled, setStorageEnabled] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[] | null>(null);
  const [releases, setReleases] = useState<Release[]>([]);
  const [workspaceCount, setWorkspaceCount] = useState(0);
  const [logStats, setLogStats] = useState<LogStats | null>(null);
  const [openDocProposalsCount, setOpenDocProposalsCount] = useState(0);
  const [openOracleCount, setOpenOracleCount] = useState(0);
  const [envKey, setEnvKey] = useState(0);
  const [commitsKey, setCommitsKey] = useState(0);
  const [secretsKey, setSecretsKey] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /*
   * Der aktive Tab wird aus der URL *abgeleitet* statt in State kopiert.
   *
   * Vorher hielt ein `useState` den Tab, und ein Effect schrieb `?tab=` in
   * diesen State und löschte den Parameter danach aus der URL — Kopieren per
   * Effect, genau das Muster hinter `set-state-in-effect`. Der Effect mutierte
   * dabei auch die von `useSearchParams` gelieferte Instanz
   * (`searchParams.delete(...)`), statt eine neue zu bauen.
   *
   * Sichtbarer Unterschied jetzt: `?tab=` bleibt in der Adresszeile stehen.
   * Damit überlebt der Tab einen Reload — vorher landete man nach F5 wieder
   * auf "overview", obwohl man dem Deep-Link gerade erst gefolgt war.
   */
  const tabParam = searchParams.get('tab');
  // `?tab=` is arbitrary text: unknown values fall back to the overview, tabs
  // that are not available here (e.g. `files` without storage) to the first
  // tab of their area. `isTab` keeps rejecting anything that is not a key.
  const availableTabs = useMemo(() => projectAvailableTabs(storageEnabled), [storageEnabled]);
  const resolvedTab = effectiveTab(tabParam ?? 'overview', availableTabs);
  const tab: Tab = isTab(resolvedTab) ? resolvedTab : 'overview';
  const area = areaOfTab(tab) ?? 'overview';
  const groupArea = isGroupArea(area);
  const setTab = useCallback(
    (next: Tab) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (next === 'overview') params.delete('tab');
          else params.set('tab', next);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  useEffect(() => {
    if (id) api.httpRequests.listRequests(id).then((r) => setHttpRequestCount(r.length)).catch(() => {});
  }, [id]);
  // Kept out of the big Promise.all: the SSH list can 403 for users without
  // access, and that must not take the whole project page down.
  useEffect(() => {
    if (id) api.ssh.listForProject(id).then((c) => setSshCount(c.length)).catch(() => {});
  }, [id]);
  // Same filter WorkflowProjectTab uses, so the badge can never disagree with
  // the list it labels (archived ones are excluded server-side by default).
  useEffect(() => {
    if (id) workflowsApi.list({ scope: 'project', projectId: id }).then((w) => setWorkflowCount(w.length)).catch(() => {});
  }, [id]);
  /*
   * `loading` und `error` werden abgeleitet statt im Effect-Rumpf gesetzt
   * (`set-state-in-effect`). `loadedId` hält, zu welchem Projekt die aktuell
   * angezeigten Daten gehören — solange das nicht die Route-`id` ist, wird
   * geladen. Der Fehler trägt seine `id` mit, damit beim Wechsel auf ein
   * anderes Projekt nicht die Fehlerbox des vorigen stehen bleibt.
   */
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const loading = id !== undefined && loadedId !== id;
  const error = failure !== null && failure.id === id ? failure.message || t('common.error') : null;

  // Remember the sub-tab per group area so a click on the area returns to it
  // (deep links count too). Skipped while loading: until the storage status
  // has arrived, `files` resolves to the first tab of its area.
  useEffect(() => {
    if (loading || !groupArea) return;
    rememberAreaTab(area, tab);
  }, [loading, groupArea, area, tab]);

  useEffect(() => {
    if (!id) return;

    const controller = new AbortController();

    Promise.all([
      api.projects.get(id),
      api.todos.list({ projectId: id }),
      api.sessions.list(id, 20),
      api.knowledge.list(id),
      api.changelog.list(id),
      api.milestones.list(id),
      api.activities.list(id, 100),
      api.research.list(id),
      api.environments.list(id),
      api.secrets.list(id),
      api.schemas.list(id),
      api.dependencies.list(id),
      api.features.list(id),
      api.manuals.list(id),
      api.harness.get({ scope: 'project', projectId: id }),
      api.commits.count(id),
      api.recurringTasks.list({ projectId: id }),
      api.snippets.list(id),
      api.attachments.storageStatus(),
      api.logs.stats(id),
      api.releases.list(id),
      api.workspaces.list(id, 'active').catch(() => [] as Workspace[]),
      api.docUpdateProposals.list({ projectId: id, status: 'open', limit: 200 }).catch(() => []),
      api.oracle.list({ projectId: id, status: 'open', limit: 500 }).catch(() => []),
    ])
      .then(([p, t, s, k, cl, ms, act, res, env, sec, sch, deps, feat, man, sl, cc, rts, snip, storage, ls, rels, wss, dprops, oracleOpen]) => {
        if (controller.signal.aborted) return;
        setFailure(null);
        setProject(p);
        setTodos(t);
        setSessions(s);
        setKnowledge(k);
        setChangelog(cl);
        setMilestones(ms);
        setActivities(act);
        setResearch(res);
        setEnvironments(env);
        setSecrets(sec);
        setSchemas(sch);
        setDependencies(deps);
        setFeatures(feat);
        setManuals(man);
        setHarnessSections(harnessSectionCount(sl));
        setCommitCount(cc?.count || 0);
        setRecurringTasks(rts);
        setSnippets(snip);
        setStorageEnabled(storage.enabled);
        setLogStats(ls);
        setReleases(rels);
        setWorkspaceCount(wss.length);
        setOpenDocProposalsCount(dprops.length);
        setOpenOracleCount(oracleOpen.length);
        if (storage.enabled) {
          backgroundRefresh(api.attachments.list(id).then(setAttachments));
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        // Leerer Fallback: die lokalisierte Ersatzmeldung setzt das Rendering
        // ein, damit `t` keine Dependency dieses Effects werden muss.
        setFailure({ id, message: errorMessage(err, '') });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadedId(id);
      });

    return () => controller.abort();
  }, [id]);

  // Aktivitäten EINMAL pro Burst nachladen (M-32). useProjectEvents bündelt
  // pro Entity — ein Burst über N Entities rief vorher N-mal
  // activities.list(100) auf.
  const activitiesTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleActivitiesRefresh = useCallback((projectId: string) => {
    clearTimeout(activitiesTimer.current);
    activitiesTimer.current = setTimeout(() => {
      backgroundRefresh(api.activities.list(projectId, 100).then(setActivities));
    }, 500);
  }, []);
  useEffect(() => () => clearTimeout(activitiesTimer.current), []);

  const handleSSEEvent = useCallback(
    (event: ProjectChangeEvent) => {
      if (!id) return;
      // Getypt über die Entity-Union (M-32): ein Eintrag für ein Event, das
      // es nicht gibt, ist ein Kompilierfehler — so fiel `log:` auf, das nie kam.
      const refetchers: Partial<Record<ProjectEventEntity, () => void>> = {
        todo: () => backgroundRefresh(api.todos.list({ projectId: id }).then(setTodos)),
        session: () => backgroundRefresh(api.sessions.list(id, 20).then(setSessions)),
        knowledge: () => backgroundRefresh(api.knowledge.list(id).then(setKnowledge)),
        changelog: () => backgroundRefresh(api.changelog.list(id).then(setChangelog)),
        milestone: () => backgroundRefresh(api.milestones.list(id).then(setMilestones)),
        project: () => backgroundRefresh(api.projects.get(id).then(setProject)),
        manual: () => backgroundRefresh(api.manuals.list(id).then(setManuals)),
        research: () => backgroundRefresh(api.research.list(id).then(setResearch)),
        environment: () => { backgroundRefresh(api.environments.list(id).then(setEnvironments)); setEnvKey((k) => k + 1); },
        secret: () => { backgroundRefresh(api.secrets.list(id).then(setSecrets)); setSecretsKey((k) => k + 1); },
        schema: () => backgroundRefresh(api.schemas.list(id).then(setSchemas)),
        dependency: () => backgroundRefresh(api.dependencies.list(id).then(setDependencies)),
        feature: () => backgroundRefresh(api.features.list(id).then(setFeatures)),
        harness: () => backgroundRefresh(api.harness.get({ scope: 'project', projectId: id }).then((h) => { setHarnessSections(harnessSectionCount(h)); })),
        'recurring-task': () => backgroundRefresh(api.recurringTasks.list({ projectId: id }).then(setRecurringTasks)),
        snippet: () => backgroundRefresh(api.snippets.list(id).then(setSnippets)),
        attachment: () => backgroundRefresh(api.attachments.list(id).then(setAttachments)),
        release: () => backgroundRefresh(api.releases.list(id).then(setReleases)),
        commit: () => { backgroundRefresh(api.commits.count(id).then((c) => setCommitCount(c.count))); setCommitsKey((k) => k + 1); },
        workspace: () => backgroundRefresh(api.workspaces.list(id, 'active').then((wss) => setWorkspaceCount(wss.length))),
        'ssh-connection': () => backgroundRefresh(api.ssh.listForProject(id).then((c) => setSshCount(c.length))),
        'workflow-definition': () => backgroundRefresh(workflowsApi.list({ scope: 'project', projectId: id }).then((w) => setWorkflowCount(w.length))),
        'doc-update-proposal': () => backgroundRefresh(api.docUpdateProposals.list({ projectId: id, status: 'open', limit: 200 }).then((d) => setOpenDocProposalsCount(d.length))),
        oracle: () => backgroundRefresh(api.oracle.list({ projectId: id, status: 'open', limit: 500 }).then((d) => setOpenOracleCount(d.length))),
      };
      refetchers[event.entity]?.();
      // Cross-dependencies: todo changes affect milestone progress and vice versa
      if (event.entity === 'todo') {
        backgroundRefresh(api.milestones.list(id).then(setMilestones));
      } else if (event.entity === 'milestone') {
        backgroundRefresh(api.todos.list({ projectId: id }).then(setTodos));
      }
      scheduleActivitiesRefresh(id);
    },
    [id, scheduleActivitiesRefresh],
  );

  useProjectEvents(id, handleSSEEvent);

  // Access moved to the project settings (T-580); old links still work.
  if (tabParam === 'access' && id) return <Navigate replace to={`/projects/${id}/settings#access`} />;
  if (loading) return <LoadingText />;
  if (error) {
    return (
      <div>
        <Link to="/" className="text-sm text-gray-500 hover:text-gray-300 mb-4 inline-block">
          &larr; {t('common.allProjects')}
        </Link>
        <div className="bg-red-900/20 border border-red-800 rounded-lg p-4">
          <p className="text-red-400">{t('common.error')}: {error}</p>
        </div>
      </div>
    );
  }
  if (!project) return <p className="text-red-400">{t('projects.notFound')}</p>;

  const tabLabels = translateTabLabels((key) => t(key));
  const tabCounts: Partial<Record<Tab, number>> = {
    todos: todos.filter((td) => td.status !== 'done' && !td.archived).length,
    milestones: milestones.filter((m) => m.status !== 'done' && !m.archived).length,
    oracle: openOracleCount, sessions: sessions.length, activity: activities.length,
    knowledge: knowledge.length, changelog: changelog.length, manual: manuals.length,
    'docs-health': openDocProposalsCount, research: research.length, snippets: snippets.length,
    files: attachments?.length, features: features.length, schemas: schemas.length,
    dependencies: dependencies.length, releases: releases.length, soul: harnessSections,
    workspaces: workspaceCount, environments: environments.length, secrets: secrets.length,
    'http-requests': httpRequestCount, ssh: sshCount,
    'recurring-tasks': recurringTasks.filter((rt) => rt.active).length,
    workflows: workflowCount, commits: commitCount, logs: logStats?.total || 0,
  };
  const areaCounts = { todos: tabCounts.todos, milestones: tabCounts.milestones, oracle: tabCounts.oracle };
  const areaLabel = t(AREA_LABEL_KEY[area]);
  const currentTabLabel = tabLabels[tab];
  const descKey = TAB_DESC_KEY[tab];
  const navProps = { activeTab: tab, availableTabs, tabLabels, areaCounts };

  return (
    <div>
      <ProjectHeader project={project} id={id!} showDescription={tab === 'overview'} />

      {/* Mobile: Sidebar toggle */}
      <button
        type="button"
        onClick={() => setSidebarOpen(true)}
        aria-expanded={sidebarOpen}
        className="lg:hidden mb-4 flex items-center gap-2 text-sm text-gray-400 hover:text-gray-200 bg-gray-800 hover:bg-gray-700 px-3 py-2 rounded-lg transition-colors"
      >
        <Menu className="w-4 h-4" aria-hidden="true" />
        <span>{groupArea ? `${areaLabel} › ${currentTabLabel}` : areaLabel}</span>
      </button>

      {/* Mobile: Sidebar drawer overlay */}
      {sidebarOpen && (
        <>
          <div className="fixed inset-0 bg-black/50 z-40 lg:hidden" onClick={() => setSidebarOpen(false)} />
          <div className="fixed inset-y-0 left-0 w-64 bg-gray-900 border-r border-gray-800 z-50 lg:hidden overflow-y-auto" style={{ paddingTop: 'max(1rem, var(--sat))', paddingBottom: 'max(1rem, var(--sab))', paddingLeft: 'max(0.75rem, var(--sal))' }}>
            <div className="flex items-center justify-between px-3 mb-4 pr-4">
              <span className="text-sm font-semibold text-gray-300">{project.name}</span>
              <button
                type="button"
                onClick={() => setSidebarOpen(false)}
                title={t('common.close')}
                aria-label={t('common.close')}
                className="text-gray-500 hover:text-gray-300 p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <ProjectAreaNav {...navProps} onSelect={(k) => { setTab(k); setSidebarOpen(false); }} variant="drawer" />
          </div>
        </>
      )}

      <div className="flex gap-6">
        {/* Desktop: Fixed sidebar */}
        {/* pb-20 keeps the last entries scrollable above the fixed notepad button (bottom-left, T-574) */}
        <div className="hidden lg:block shrink-0 sticky top-4 self-start max-h-[calc(100vh-2rem)] overflow-y-auto pb-20">
          <ProjectAreaNav {...navProps} onSelect={setTab} />
        </div>

        {/* Content area */}
        <div className="flex-1 min-w-0 space-y-4">
          {groupArea && (
            <ProjectAreaHeader area={area} activeTab={tab} availableTabs={availableTabs} tabLabels={tabLabels} tabCounts={tabCounts} onSelect={setTab} />
          )}
          <ProjectTabShell
            title={currentTabLabel}
            description={descKey ? t(descKey) : undefined}
            count={tabCounts[tab]}
            hideHeader={groupArea || tab === 'overview'}
          >
            {tab === 'overview' && (
              <ProjectOverview
                project={project}
                id={id!}
                todos={todos}
                milestones={milestones}
                activities={activities}
                environments={environments}
                openOracleCount={openOracleCount}
                openDocProposalsCount={openDocProposalsCount}
                onNavigate={setTab}
              />
            )}
            {tab === 'todos' && (
              <>
                <PendingQuestionsWidget projectId={id} className="mb-4" />
                <TodoBoard
                  todos={todos}
                  milestones={milestones}
                  projectId={id}
                  onUpdate={() => { backgroundRefresh(api.todos.list({ projectId: id }).then(setTodos)); }}
                />
              </>
            )}
            {/*
              Harness ersetzt Soul an dieser Stelle (T-444). Der Tab-Schlüssel
              bleibt `soul`, damit bestehende Deep-Links und gespeicherte
              `?tab=`-Werte weiter funktionieren; die Beschriftung kommt aus
              der Tab-Tabelle.
            */}
            {tab === 'soul' && (
              <HarnessView owner={{ scope: 'project', projectId: id }} resolveProjectId={id} />
            )}
            {tab === 'milestones' && (
              <MilestoneList
                milestones={milestones}
                todos={todos}
                projectId={id!}
                onUpdate={() => { backgroundRefresh(api.milestones.list(id!).then(setMilestones)); }}
              />
            )}
            {tab === 'sessions' && <SessionList sessions={sessions} />}
            {tab === 'knowledge' && <KnowledgeList entries={knowledge} projectId={id} onUpdate={() => { backgroundRefresh(api.knowledge.list(id).then(setKnowledge)); }} />}
            {tab === 'changelog' && <ChangelogList entries={changelog} projectId={id} project={project} onUpdate={() => { backgroundRefresh(api.changelog.list(id!).then(setChangelog)); }} />}
            {tab === 'manual' && <ManualView projectId={id} entries={manuals} onUpdate={() => { backgroundRefresh(api.manuals.list(id!).then(setManuals)); }} />}
            {tab === 'docs-health' && <DocsHealthList projectId={id!} basePath={`/projects/${id!}`} />}
            {tab === 'graph' && <KnowledgeGraphView projectId={id!} basePath={`/projects/${id!}`} />}
            {tab === 'oracle' && <OracleView projectId={id!} basePath={`/projects/${id!}`} />}
            {tab === 'features' && <FeatureList entries={features} projectId={id!} />}
            {tab === 'schemas' && <SchemaList entries={schemas} projectId={id!} />}
            {tab === 'dependencies' && <DependencyList entries={dependencies} projectId={id!} />}
            {tab === 'snippets' && <SnippetList entries={snippets} projectId={id} />}
            {tab === 'workspaces' && <WorkspaceList projectId={id!} />}
            {tab === 'research' && <ResearchList entries={research} projectId={id} onUpdate={() => { backgroundRefresh(api.research.list(id!).then(setResearch)); }} />}
            {tab === 'environments' && <EnvironmentList key={envKey} projectId={id} />}
            {tab === 'secrets' && <SecretsList key={secretsKey} projectId={id} />}
            {tab === 'http-requests' && <HttpRequestsTab projectId={id!} />}
            {tab === 'ssh' && <SshConnectionsTab scope={{ projectId: id! }} />}
            {tab === 'kube' && <KubeClustersTab scope={{ projectId: id! }} />}
            {tab === 'recurring-tasks' && <RecurringTaskList entries={recurringTasks} projectId={id} />}
            {tab === 'workflows' && (
              <WorkflowProjectTab scope="project" projectId={id} />
            )}
            {tab === 'commits' && <CommitList key={commitsKey} projectId={id!} gitRepositories={project.gitRepositories} />}
            {tab === 'files' && <AttachmentList projectId={id!} showUpload />}
            {tab === 'releases' && <ReleaseList entries={releases} projectId={id!} />}
            {tab === 'logs' && <LogList projectId={id} />}
            {tab === 'activity' && <ActivityList activities={activities} />}
          </ProjectTabShell>
        </div>
      </div>
    </div>
  );
}
