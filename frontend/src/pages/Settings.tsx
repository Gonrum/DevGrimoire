import { useState } from 'react';
import { Bell, Bot, ClipboardList, DatabaseBackup, FolderGit2, Ghost, Globe, KeyRound, LayoutTemplate, MessagesSquare, Network, Plug, RefreshCw, ScrollText, TerminalSquare, Users } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../hooks/useAuth';
import UserManagement from './UserManagement';
import AuditLog from './AuditLog';
import ReplicationSettings from '../components/ReplicationSettings';
import WebSearchSettings from '../components/WebSearchSettings';
import NotificationsSettings from '../components/settings/NotificationsSettings';
import BackupSettings from '../components/settings/BackupSettings';
import CustomerTemplatesSettings from '../components/settings/CustomerTemplatesSettings';
import ChatLogSettings from '../components/settings/ChatLogSettings';
import InstructionsSettings from '../components/settings/InstructionsSettings';
import HarnessSettings from '../components/settings/HarnessSettings';
import ApiKeysSettings from '../components/settings/ApiKeysSettings';
import ConnectedAppsSettings from '../components/settings/ConnectedAppsSettings';
import MyLlmSettings from '../components/settings/MyLlmSettings';
import LlmEndpointsSettings from '../components/settings/LlmEndpointsSettings';
import OnboardingBanner from '../components/settings/OnboardingBanner';
import SshSettings from '../components/settings/SshSettings';
import WorkspaceSettings from '../components/settings/WorkspaceSettings';
import { SettingsShell } from '../components/ui/SettingsShell';
import { matchOption } from '../lib/narrow';

/**
 * Die Tab-Schlüssel als Laufzeit-Liste, nicht nur als Typ: `OnboardingBanner`
 * liefert `onJumpTo(tab: string)`, und ein `as SettingsTab` darauf wäre eine
 * Behauptung. Mit der Liste lässt sich der Wert prüfen (`matchOption`), womit
 * ein umbenannter Tab-Key nicht mehr in einen State läuft, den kein Zweig
 * rendert (leere Settings-Seite), sondern still ignoriert wird.
 */
const SETTINGS_TABS = [
  'instructions', 'harness', 'apikeys', 'connectedApps', 'notifications', 'myllm', 'llmEndpoints', 'chatlog',
  'websearch', 'users', 'auditlog', 'replication', 'backups', 'customerTemplates', 'ssh', 'workspaces',
] as const;

type SettingsTab = (typeof SETTINGS_TABS)[number];

export default function Settings() {
  const { t } = useTranslation();
  const { user, authEnabled } = useAuth();
  const isAdmin = authEnabled && user?.role === 'admin';
  const [tab, setTab] = useState<SettingsTab>('instructions');

  // T-328: four IA buckets instead of three. Agent-stack groups everything
  // that shapes how/what the agent thinks (LLMs, RAG, web-search, prompts,
  // workflow agent). Access groups auth surfaces. Infra groups data
  // movement & templating. Observe groups notification + log surfaces.
  const tabs: { key: SettingsTab; label: string; icon: LucideIcon; group?: string; adminOnly?: boolean }[] = [
    { key: 'instructions', icon: ScrollText, label: t('settings.tabInstructions'), group: t('settings.groupAgentStack') },
    { key: 'harness', icon: Ghost, label: t('settings.tabHarness'), group: t('settings.groupAgentStack'), adminOnly: true },
    { key: 'myllm', icon: Bot, label: t('settings.tabMyLlm'), group: t('settings.groupAgentStack') },
    { key: 'llmEndpoints', icon: Network, label: t('settings.tabLlmEndpoints'), group: t('settings.groupAgentStack'), adminOnly: true },
    { key: 'websearch', icon: Globe, label: t('settings.tabWebSearch'), group: t('settings.groupAgentStack'), adminOnly: true },

    { key: 'apikeys', icon: KeyRound, label: t('settings.tabApiKeys'), group: t('settings.groupAccess') },
    { key: 'connectedApps', icon: Plug, label: t('settings.tabConnectedApps'), group: t('settings.groupAccess') },
    { key: 'users', icon: Users, label: t('settings.tabUsers'), group: t('settings.groupAccess'), adminOnly: true },

    { key: 'backups', icon: DatabaseBackup, label: t('settings.tabBackups'), group: t('settings.groupInfra'), adminOnly: true },
    { key: 'replication', icon: RefreshCw, label: t('settings.tabReplication'), group: t('settings.groupInfra'), adminOnly: true },
    { key: 'ssh', icon: TerminalSquare, label: t('settings.tabSsh'), group: t('settings.groupInfra'), adminOnly: true },
    { key: 'workspaces', icon: FolderGit2, label: t('settings.tabWorkspaces'), group: t('settings.groupInfra'), adminOnly: true },
    { key: 'customerTemplates', icon: LayoutTemplate, label: t('settings.tabCustomerTemplates'), group: t('settings.groupInfra'), adminOnly: true },

    { key: 'notifications', icon: Bell, label: t('settings.tabNotifications'), group: t('settings.groupObserve') },
    { key: 'auditlog', icon: ClipboardList, label: t('settings.tabAuditLog'), group: t('settings.groupObserve'), adminOnly: true },
    { key: 'chatlog', icon: MessagesSquare, label: t('settings.tabChatLog'), group: t('settings.groupObserve'), adminOnly: true },
  ];

  const visibleTabs = tabs.filter((tb) => !tb.adminOnly || isAdmin);

  return (
    <SettingsShell title={t('settings.title')} tabs={visibleTabs} activeTab={tab} onTabChange={setTab}>
      {isAdmin && (
        <OnboardingBanner
          onJumpTo={(key) => {
            const next = matchOption(key, SETTINGS_TABS);
            if (next) setTab(next);
          }}
        />
      )}
      {tab === 'instructions' && <InstructionsSettings />}
      {tab === 'harness' && isAdmin && <HarnessSettings />}
      {tab === 'apikeys' && <ApiKeysSettings />}
      {tab === 'connectedApps' && <ConnectedAppsSettings />}
      {tab === 'notifications' && <NotificationsSettings />}
      {tab === 'myllm' && <MyLlmSettings />}
      {tab === 'llmEndpoints' && isAdmin && <LlmEndpointsSettings />}
      {tab === 'users' && isAdmin && <UserManagement />}
      {tab === 'auditlog' && isAdmin && <AuditLog />}
      {tab === 'chatlog' && isAdmin && <ChatLogSettings />}
      {tab === 'websearch' && isAdmin && <WebSearchSettings />}
      {tab === 'backups' && isAdmin && <BackupSettings />}
      {tab === 'customerTemplates' && isAdmin && <CustomerTemplatesSettings />}
      {tab === 'replication' && isAdmin && <ReplicationSettings />}
      {tab === 'ssh' && isAdmin && <SshSettings />}
      {tab === 'workspaces' && isAdmin && <WorkspaceSettings />}
    </SettingsShell>
  );
}
