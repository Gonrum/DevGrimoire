import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { History, MessageSquarePlus, Sparkles } from 'lucide-react';
import {
  ChatAttachmentRef,
  ChatContextRef,
  ChatMessage,
  ChatMineSession,
  ChatResponseMetrics,
  ChatRetryInfo,
  ChatSession,
  ChatStreamHandlers,
  ChatToolCallRecord,
  Customer,
  Project,
  UserLlmConfig,
  api,
  isTurnInProgress,
} from '../api/client';
import { streamBrowserLlm, BrowserLlmMessage } from '../api/browserLlmClient';
import ToolConfirmDialog from './ToolConfirmDialog';
import { errorMessage, isRecord, optionOr } from '../lib/narrow';
import Markdown from './Markdown';
import Button from './ui/Button';
import { ChatSessionList } from './chat/ChatSessionList';
import { placeFromLocation, type ChatPlaceInput } from '../lib/chat-place';
import { parseOpenLink } from '../lib/entity-links';
import { repeatsUnansweredQuestion } from '../lib/repeated-question';

/** The user's last dock conversation (one per user, not per project). */
const LAST_DOCK_SESSION_KEY = 'chat.lastDockSession';
const DOCK_WIDTH_KEY = 'devgrimoire_chat_dock_width';
const DOCK_DEFAULT_WIDTH = 440;
const DOCK_MIN_WIDTH = 320;

function loadDockWidth(): number {
  if (typeof window === 'undefined') return DOCK_DEFAULT_WIDTH;
  const stored = localStorage.getItem(DOCK_WIDTH_KEY);
  const n = stored ? parseInt(stored, 10) : NaN;
  return Number.isFinite(n) && n >= DOCK_MIN_WIDTH ? n : DOCK_DEFAULT_WIDTH;
}

interface StreamingToolCall {
  id: string;
  name: string;
  arguments: string;
  success?: boolean;
  summary?: string;
}

/*
 * Laufzeit-Whitelist der Stream-Phasen. Das SSE-Feld `status.phase` ist auf der
 * Leitung ein blosser `string`; vorher stand hier ein Cast auf die Union hinter
 * einem `includes`-Test, der die Verengung nicht mitnahm. Der Typ wird jetzt aus
 * der Liste abgeleitet, damit beide nicht auseinanderlaufen koennen.
 */
const STREAMING_PHASES = ['queued', 'context', 'thinking', 'tool_call', 'responding'] as const;

export type StreamingPhase = (typeof STREAMING_PHASES)[number];

interface StreamingState {
  content: string;
  contextRefs: ChatContextRef[];
  toolCalls: StreamingToolCall[];
  phase: StreamingPhase;
  activeToolName?: string;
  metrics?: ChatResponseMetrics;
  /** The server is retrying the turn (T-559); cleared by the first output. */
  retry?: ChatRetryInfo;
  /** Browser-mode timestamps so we can build metrics locally on persist. */
  browserStartMs?: number;
  browserFirstTokenMs?: number;
}

/** The streamed turn as an assistant message (after `done`, or the part before an error). */
function streamedAssistantMessage(s: StreamingState): ChatMessage {
  const toolCallRecords: ChatToolCallRecord[] | undefined = s.toolCalls.length > 0
    ? s.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
        success: tc.success ?? false,
        error: tc.success === false ? tc.summary : undefined,
      }))
    : undefined;
  return {
    role: 'assistant',
    content: s.content,
    timestamp: new Date().toISOString(),
    contextUsed: s.contextRefs.length > 0 ? s.contextRefs : undefined,
    toolCalls: toolCallRecords,
    metrics: s.metrics,
  };
}

interface PendingAttachment {
  /** Stable local id while the upload is in flight. */
  tempId: string;
  file: File;
  status: 'uploading' | 'ready' | 'error';
  /** ID assigned by the backend after successful upload. */
  attachmentId?: string;
  error?: string;
  /** For image previews — object URL, revoked on removal / send. */
  objectUrl?: string;
  /** Project of the place the file was uploaded at; sending needs the same one. */
  projectId: string;
}

const CHAT_ATTACHMENT_ACCEPT =
  '.md,.txt,.json,.csv,.xml,.yaml,.yml,.toml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sh,.bash,.java,.c,.cpp,.h,.hpp,.cs,.php,.rb,.sql,.graphql,.svelte,.vue,.prisma,.ini,.cfg,.html,.css,.pdf,text/*,application/json,application/pdf,application/x-yaml,image/jpeg,image/png,image/webp,image/gif';

/**
 * Thumbnail eines Chat-Anhangs. Schlägt das Laden fehl (abgelaufenes Token,
 * gelöschter Anhang), steht statt eines kaputten Bild-Icons der Dateiname da.
 */
function ChatAttachmentImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm text-xs bg-gray-900/70 border border-gray-700 text-gray-400 font-mono">
        🖼 {alt}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFailed(true)}
      className="max-h-32 max-w-[180px] rounded-sm border border-gray-700 object-cover"
    />
  );
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}

function streamingStatusKey(phase: StreamingPhase): string {
  switch (phase) {
    case 'context': return 'chat.streamContext';
    case 'tool_call': return 'chat.streamToolCall';
    case 'responding': return 'chat.streamResponding';
    case 'thinking': return 'chat.streamThinking';
    default: return 'chat.streamQueued';
  }
}

/**
 * Normalize a tool-call `arguments` string before replaying it to the LLM
 * (browser-mode). Mirrors the same helper in the backend controller — some
 * providers (Ollama Cloud) strictly re-validate the assistant's previous
 * tool_call on the next iteration and 400 on streaming-accumulator artefacts.
 * Returns `"{}"` on unparseable input so replay never crashes.
 */
function canonicalizeJsonArgs(raw: string | undefined | null): string {
  if (!raw || !raw.trim()) return '{}';
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return '{}';
  }
}

/**
 * Abbruch durch den Nutzer (`AbortController.abort()`).
 *
 * Vorher stand an beiden Aufrufstellen `(err as Error).name === 'AbortError'`.
 * Der Cast behauptete `Error`, wo `unknown` steht — und der Property-Zugriff
 * wirft bei einem geworfenen `null`/`undefined` **im catch-Block selbst**.
 * Im aeusseren catch von `sendMessage` steht `setStreaming(null)` hinter genau
 * dieser Zeile: der Dock bliebe dann dauerhaft im Streaming-Zustand (Textarea
 * gesperrt, nur noch "Stop"), ohne dass eine Meldung erscheint.
 *
 * `isRecord` deckt beide realen Formen ab — `DOMException` aus `fetch` und
 * `Error` aus `browserLlmClient`.
 */
function isAbortError(err: unknown): boolean {
  return isRecord(err) && err.name === 'AbortError';
}

/** Max per-file size check (client-side — final check is server-side). */
const CHAT_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

/*
 * Tab labels for the place hint. `?tab=` is free text: unknown values show
 * as they are. Static keys (no template strings) so they stay greppable.
 */
const PROJECT_TAB_LABEL_KEYS: Record<string, string> = {
  overview: 'projectDetail.tab.overview',
  todos: 'projectDetail.tab.todos',
  milestones: 'projectDetail.tab.milestones',
  sessions: 'projectDetail.tab.sessions',
  activity: 'projectDetail.tab.activity',
  knowledge: 'projectDetail.tab.knowledge',
  changelog: 'projectDetail.tab.changelog',
  manual: 'projectDetail.tab.manual',
  'docs-health': 'projectDetail.tab.docsHealth',
  graph: 'projectDetail.tab.graph',
  oracle: 'projectDetail.tab.oracle',
  research: 'projectDetail.tab.research',
  snippets: 'projectDetail.tab.snippets',
  files: 'projectDetail.tab.files',
  features: 'projectDetail.tab.features',
  schemas: 'projectDetail.tab.schemas',
  dependencies: 'projectDetail.tab.dependencies',
  releases: 'projectDetail.tab.releases',
  soul: 'projectDetail.tab.soul',
  workspaces: 'projectDetail.tab.workspaces',
  environments: 'projectDetail.tab.environments',
  secrets: 'projectDetail.tab.secrets',
  'http-requests': 'projectDetail.tab.httpRequests',
  ssh: 'projectDetail.tab.ssh',
  kube: 'projectDetail.tab.kube',
  'recurring-tasks': 'projectDetail.tab.recurringTasks',
  workflows: 'nav.workflows',
  commits: 'projectDetail.tab.commits',
  logs: 'projectDetail.tab.logs',
  access: 'projectDetail.tab.access',
};

const CUSTOMER_TAB_LABEL_KEYS: Record<string, string> = {
  overview: 'customers.tab.overview',
  projects: 'customers.tab.projects',
  todos: 'customers.tab.todos',
  activity: 'customers.tab.activity',
  knowledge: 'customers.tab.knowledge',
  manual: 'customers.tab.manual',
  workflows: 'customers.tab.workflows',
  files: 'customers.tab.files',
  soul: 'customers.tab.soul',
  snippets: 'customers.tab.snippets',
  research: 'customers.tab.research',
  environments: 'customers.tab.environments',
  secrets: 'customers.tab.secrets',
  monitoring: 'customers.tab.monitoring',
  ssh: 'customers.tab.ssh',
  kube: 'customers.tab.kube',
  automation: 'nav.workflows',
  contacts: 'customers.tab.contacts',
};

/** Display text of a place: `Name` or `Name · Tab`; null without project/customer. */
function placeDisplay(
  place: { projectId?: string; customerId?: string; label?: string; page?: string } | undefined,
  t: TFunction,
): string | null {
  if (!place || (!place.projectId && !place.customerId)) return null;
  const label = place.label || (place.projectId ? t('chat.project') : t('chat.customer'));
  if (!place.page) return label;
  const keys = place.projectId ? PROJECT_TAB_LABEL_KEYS : CUSTOMER_TAB_LABEL_KEYS;
  const key = keys[place.page];
  return t('chat.placeLabel', { label, page: key ? t(key) : place.page });
}

/**
 * Wire marker the backend sends instead of a turn from a place the user may
 * not see; rendered as `chat.hiddenTurn`.
 */
const HIDDEN_TURN_TEXT = '[Inhalt aus einem Bereich ohne Zugriff]';

/**
 * Wire marker the backend sends as the title of a dock session whose first
 * question the user may not see; rendered as `chat.hiddenTitle`.
 */
const HIDDEN_TITLE = 'Gespräch';

/**
 * The visible messages, each user message with a place hint when its place
 * differs from the previous user message's. Messages without a place count as
 * "no place" in dock sessions; legacy sessions (with an owner) show nothing
 * for them, their place is the session's owner.
 */
function placeLabelledMessages(
  session: ChatSession,
  t: TFunction,
): Array<{ message: ChatMessage; placeLabel?: string }> {
  const dock = !session.projectId && !session.customerId && session.ideAgent !== true;
  let previous: string | undefined;
  return session.messages
    .filter((m) => m.role !== 'system')
    .map((message) => {
      if (message.role === 'user' && message.content === HIDDEN_TURN_TEXT) {
        return { message: { ...message, content: t('chat.hiddenTurn') } };
      }
      if (message.role !== 'user') return { message };
      const text = placeDisplay(message.place, t) ?? (dock ? t('chat.placeNone') : '');
      if (text === previous) return { message };
      previous = text;
      return text ? { message, placeLabel: text } : { message };
    });
}

export default function ChatDock() {
  const { t } = useTranslation();
  const location = useLocation();

  const [open, setOpen] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [featureEnabled, setFeatureEnabled] = useState<boolean>(true);
  /* Name lookups for the place hint (header and optimistic message label). */
  const [projects, setProjects] = useState<Project[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  /** History list of the user's conversations; `null` while loading. */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<ChatMineSession[] | null>(null);
  const historyShown = useMemo(
    () => history?.map((s) => (s.title === HIDDEN_TITLE ? { ...s, title: t('chat.hiddenTitle') } : s)) ?? null,
    [history, t],
  );
  const [session, setSession] = useState<ChatSession | null>(null);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState<StreamingState | null>(null);
  /**
   * The streamed state last turned into a message. The append runs inside a
   * `setStreaming` updater, which StrictMode calls twice: without this guard the
   * message showed up twice in dev.
   */
  const appendedStreamRef = useRef<StreamingState | null>(null);
  const appendStreamed = useCallback((s: StreamingState, message: ChatMessage) => {
    if (appendedStreamRef.current === s) return;
    appendedStreamRef.current = s;
    setSession((prev) => prev ? { ...prev, messages: [...prev.messages, message] } : prev);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [userLlm, setUserLlm] = useState<UserLlmConfig | null>(null);
  /** Dismissible info line (browser fallback, dropped attachments). */
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [retryDraft, setRetryDraft] = useState<string | null>(null);
  /**
   * Attachments of the last sent message. "Retry" puts them back with the
   * text, so the resent question is the same question — the server then
   * reuses the stored one instead of storing it twice (T-559).
   */
  const lastSentAttachmentsRef = useRef<PendingAttachment[]>([]);
  const [briefingMode, setBriefingMode] = useState(false);
  /*
   * Namen der schreibenden Tools, vom Backend geliefert (T-415). Kommt die
   * Liste nicht an, bleibt sie leer — dann wird NICHT nachgefragt. Das ist die
   * bewusste Richtung: eine kaputte Konfiguration darf den Chat nicht mit
   * Dialogen fluten, die niemand beantworten kann. Der Schutz greift, sobald
   * die Konfiguration da ist, und die ist Teil desselben Aufrufs, der ohnehin
   * für jeden Chat nötig ist.
   */
  const [writeTools, setWriteTools] = useState<Set<string>>(new Set());
  /**
   * Offene Bestätigung. `resolve` gibt die wartende Tool-Schleife frei —
   * `true` = ausführen, `false` = ablehnen.
   */
  const [pendingConfirm, setPendingConfirm] = useState<{
    name: string;
    args: Record<string, unknown>;
    resolve: (ok: boolean) => void;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  /** Folgt die Ansicht dem Ende? Falsch, sobald der Nutzer hochscrollt (M-42). */
  const stickToBottom = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // --- Attachments (M-10 text, M-11 images) ---
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  // Cache whether any configured endpoint is vision-capable (for the no-vision banner).
  const [visionAvailable, setVisionAvailable] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api.chat.getConfig().then((cfg) => {
      if (cancelled) return;
      setVisionAvailable(cfg.endpoints.some((e) => e.visionCapable));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [open]);

  const hasPendingImage = pendingAttachments.some((p) => isImageFile(p.file));
  const noVisionBanner = hasPendingImage && !visionAvailable;

  /*
   * The place shown in the header. Sending, uploading and tool calls read the
   * place from the location again at the moment they happen (never from
   * state), so a message is always asked where the user stands.
   */
  /* Latest location for async loops that outlive the render they started in. */
  const locationRef = useRef(location);
  useEffect(() => {
    locationRef.current = location;
  }, [location]);
  const currentPlace = useMemo(
    () => placeFromLocation(location.pathname, location.search),
    [location.pathname, location.search],
  );
  /** The place with the name of its project/customer (empty label when unknown). */
  const labelledPlace = useCallback(
    (place: ChatPlaceInput): ChatMessage['place'] => {
      if (place.projectId) {
        const name = projects.find((p) => p._id === place.projectId)?.name;
        return { ...place, ...(name ? { label: name } : {}) };
      }
      if (place.customerId) {
        const name = customers.find((c) => c._id === place.customerId)?.name;
        return { ...place, ...(name ? { label: name } : {}) };
      }
      return undefined;
    },
    [projects, customers],
  );
  const currentPlaceText = placeDisplay(labelledPlace(currentPlace), t);
  const attachAllowed = !!currentPlace.projectId;
  /*
   * Briefing ends in a project milestone, a write tool. Dock sessions are
   * read-only, so briefing exists only in legacy project sessions.
   */
  const briefingAllowed = !!session?.projectId && session.ideAgent !== true;
  const briefingActive = briefingMode && briefingAllowed;

  /** Resolves while a dock session is being created on first use. */
  const creatingSessionRef = useRef<Promise<string> | null>(null);
  /*
   * Id of the open session, set as soon as a created one resolves: a second
   * caller before the re-render must not create another session.
   */
  const sessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    sessionIdRef.current = session?._id ?? null;
  }, [session?._id]);

  /** The open session's id; creates a dock session (no owner) when there is none. */
  const ensureSession = useCallback(async (): Promise<string> => {
    if (session) return session._id;
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!creatingSessionRef.current) {
      creatingSessionRef.current = api.chat.createSession().then((created) => {
        sessionIdRef.current = created._id;
        setSession(created);
        return created._id;
      });
    }
    try {
      return await creatingSessionRef.current;
    } finally {
      creatingSessionRef.current = null;
    }
  }, [session]);

  const clearPendingAttachments = useCallback(() => {
    setPendingAttachments((prev) => {
      prev.forEach((p) => p.objectUrl && URL.revokeObjectURL(p.objectUrl));
      return [];
    });
  }, []);

  const uploadFiles = useCallback(
    async (files: FileList | File[]) => {
      // Uploads are bound to the project of the place (the backend refuses others).
      const place = placeFromLocation(location.pathname, location.search);
      const placeProjectId = place.projectId;
      if (!placeProjectId) {
        setError(t('chat.attachNeedsProject'));
        return;
      }
      let currentSessionId: string;
      try {
        currentSessionId = await ensureSession();
      } catch (err) {
        setError(errorMessage(err, t('common.error')));
        return;
      }
      const list = Array.from(files);
      for (const file of list) {
        // The user may navigate during a batch: stop once the place changed.
        const now = placeFromLocation(locationRef.current.pathname, locationRef.current.search);
        if (now.projectId !== place.projectId || now.customerId !== place.customerId) break;
        const tempId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const objectUrl = isImageFile(file) ? URL.createObjectURL(file) : undefined;
        if (file.size > CHAT_ATTACHMENT_MAX_BYTES) {
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          setPendingAttachments((prev) => [
            ...prev,
            { tempId, file, status: 'error', error: t('chat.attachTooLarge'), projectId: placeProjectId },
          ]);
          continue;
        }
        setPendingAttachments((prev) => [...prev, { tempId, file, status: 'uploading', objectUrl, projectId: placeProjectId }]);
        try {
          const res = await api.chat.uploadAttachment(currentSessionId, file, place);
          setPendingAttachments((prev) =>
            prev.map((p) =>
              p.tempId === tempId ? { ...p, status: 'ready', attachmentId: res.id } : p,
            ),
          );
        } catch (err) {
          setPendingAttachments((prev) =>
            prev.map((p) =>
              p.tempId === tempId
                ? { ...p, status: 'error', error: err instanceof Error ? err.message : 'Upload failed' }
                : p,
            ),
          );
        }
      }
    },
    [location.pathname, location.search, ensureSession, t],
  );

  const removePendingAttachment = useCallback((tempId: string) => {
    setPendingAttachments((prev) => {
      const removed = prev.find((p) => p.tempId === tempId);
      if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
      return prev.filter((p) => p.tempId !== tempId);
    });
  }, []);

  /*
   * Attachments belong to the project they were uploaded at; the backend
   * refuses them for a message asked elsewhere. A change of place drops them
   * (with a notice) instead of failing on send.
   */
  const placeProjectId = currentPlace.projectId;
  useEffect(() => {
    const stale = pendingAttachments.filter((p) => p.projectId !== placeProjectId);
    if (stale.length === 0) return;
    stale.forEach((p) => p.objectUrl && URL.revokeObjectURL(p.objectUrl));
    const staleIds = new Set(stale.map((p) => p.tempId));
    setPendingAttachments((prev) => prev.filter((p) => !staleIds.has(p.tempId)));
    setFallbackNotice(t('chat.attachmentsDropped'));
  }, [pendingAttachments, placeProjectId, t]);

  const [dockWidth, setDockWidth] = useState<number>(loadDockWidth);
  const [resizing, setResizing] = useState(false);
  const resizingRef = useRef(false);

  // Resize logic — only applied on sm+ (Mobile bleibt full-width)
  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: MouseEvent) => {
      const vw = window.innerWidth;
      const max = Math.floor(vw * 0.8);
      const next = Math.min(Math.max(vw - e.clientX, DOCK_MIN_WIDTH), max);
      setDockWidth(next);
    };
    const onUp = () => {
      resizingRef.current = false;
      setResizing(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [resizing]);

  // Persist width (debounced via effect on commit)
  useEffect(() => {
    if (resizing) return;
    localStorage.setItem(DOCK_WIDTH_KEY, String(dockWidth));
  }, [dockWidth, resizing]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizingRef.current = true;
    setResizing(true);
  };

  const resetWidth = () => {
    setDockWidth(DOCK_DEFAULT_WIDTH);
  };

  // Fetch feature-enabled flag eagerly so we can hide the floating button
  // when an admin has globally disabled chat.
  useEffect(() => {
    api.chat.getConfig()
      .then((cfg) => {
        setFeatureEnabled(cfg.enabled !== false);
        setConfigured((cfg.endpoints?.length ?? 0) > 0);
        setWriteTools(new Set(cfg.writeTools ?? []));
      })
      .catch(() => setFeatureEnabled(false));
  }, []);

  // Fetch profile + name lists (for the place hint) when opening
  useEffect(() => {
    if (!open) return;
    api.profile.get()
      .then((p) => setUserLlm(p.llmConfig ?? null))
      .catch(() => setUserLlm(null));
    if (projects.length === 0) {
      api.projects.list()
        .then(setProjects)
        .catch(() => setProjects([]));
    }
    if (customers.length === 0) {
      api.customers.list()
        .then(setCustomers)
        .catch(() => setCustomers([]));
    }
  }, [open, projects.length, customers.length]);

  // Load detailed session with messages
  const loadSession = useCallback(async (id: string) => {
    setLoadingSession(true);
    try {
      const s = await api.chat.getSession(id);
      setSession(s);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error loading session');
      return false;
    } finally {
      setLoadingSession(false);
    }
  }, []);

  // On first open: restore the user's last dock conversation (one per user).
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!open || restoredRef.current) return;
    restoredRef.current = true;
    const lastId = localStorage.getItem(LAST_DOCK_SESSION_KEY);
    if (!lastId) return;
    void loadSession(lastId).then((ok) => {
      if (ok) return;
      // Deleted or no longer visible: start empty instead of showing the error.
      localStorage.removeItem(LAST_DOCK_SESSION_KEY);
      setError(null);
    });
  }, [open, loadSession]);

  // Remember the open conversation.
  useEffect(() => {
    if (session?._id) localStorage.setItem(LAST_DOCK_SESSION_KEY, session._id);
  }, [session?._id]);

  const loadHistory = useCallback(async () => {
    try {
      setHistory(await api.chat.listMine());
    } catch (err) {
      setHistory([]);
      setError(errorMessage(err, t('common.error')));
    }
  }, [t]);

  const toggleHistory = useCallback(() => {
    if (!historyOpen) {
      setHistory(null);
      void loadHistory();
    }
    setHistoryOpen(!historyOpen);
  }, [historyOpen, loadHistory]);

  // Auto-Scroll (M-42). Eine neue Nachricht holt die Ansicht immer ans Ende.
  // Während des Streamings nur, solange der Nutzer nicht hochgescrollt hat —
  // vorher startete jedes Token eine eigene smooth-Animation, und wer während
  // einer Antwort nach oben las, wurde sofort zurückgezogen. Ohne Animation:
  // pro Token stapelten sich sonst hunderte, und die Scroll-Events einer
  // laufenden smooth-Animation hielte onScroll für ein Hochscrollen.
  useEffect(() => {
    stickToBottom.current = true;
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [session?.messages?.length]);
  useEffect(() => {
    if (stickToBottom.current) messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [streaming?.content]);

  // Keyboard: ESC closes
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !streaming) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, streaming]);

  // Cancel stream when dock closes or project changes
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  /** Opens a stored conversation from the history list. */
  const openConversation = useCallback(async (id: string) => {
    setHistoryOpen(false);
    if (session?._id === id) return;
    setBriefingMode(false);
    setError(null);
    setRetryDraft(null);
    clearPendingAttachments();
    await loadSession(id);
  }, [session?._id, loadSession, clearPendingAttachments]);

  /** Empties the dock; the next send creates a new session. */
  const resetConversation = useCallback(() => {
    setSession(null);
    setBriefingMode(false);
    setError(null);
    setRetryDraft(null);
    clearPendingAttachments();
    localStorage.removeItem(LAST_DOCK_SESSION_KEY);
  }, [clearPendingAttachments]);

  const newConversation = useCallback(() => {
    setHistoryOpen(false);
    resetConversation();
  }, [resetConversation]);

  const deleteConversation = useCallback(async (id: string) => {
    await api.chat.deleteSession(id);
    setHistory((prev) => prev?.filter((s) => s._id !== id) ?? prev);
    if (session?._id === id) resetConversation();
  }, [session?._id, resetConversation]);

  /**
   * Fragt vor einem schreibenden Tool nach (T-415).
   *
   * Gibt `true` zurück, wenn ausgeführt werden darf. Lesende Tools passieren
   * ohne Dialog — sonst wäre jede Recherche ein Klickmarathon.
   *
   * Die Schleife wartet hier bewusst: der Dialog ist kein Nebenläufer, sondern
   * ein Halt. Der Aufrufer MUSS auch im Ablehnungsfall ein `tool`-Ergebnis in
   * die Konversation schreiben — das Modell erwartet zu jedem `tool_call` eine
   * Antwort, sonst läuft der nächste Durchlauf in einen Provider-Fehler.
   */
  const confirmToolCall = useCallback(
    (name: string, args: Record<string, unknown>): Promise<boolean> => {
      if (!writeTools.has(name)) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        setPendingConfirm({ name, args, resolve });
      });
    },
    [writeTools],
  );

  /*
   * Der Resume nach einer Bestätigung benutzt dieselben Handler wie der
   * ursprüngliche Stream — und die Handler brauchen den Resume. Eine direkte
   * Referenz wäre zirkulär, deshalb ein Ref (dasselbe Muster wie beim
   * bestehenden `handleSaveRef` in dieser Datei).
   */
  const resumeRef = useRef<
    (sessionId: string, callId: string, approved: boolean, abort: AbortController) => void
  >(() => {});

  /**
   * Die Ereignis-Handler des Server-Streams.
   *
   * Als Fabrik herausgezogen, weil der Resume nach einer Bestätigung denselben
   * Ereignisstrom liefert (T-415) — zwei Kopien liefen garantiert auseinander.
   */
  const serverStreamHandlers = useCallback(
    (sessionId: string, content: string, abort: AbortController): ChatStreamHandlers => ({
        onContext: (refs) => {
          setStreaming((s) => s ? { ...s, contextRefs: refs, phase: 'context' } : s);
        },
        onStatus: (status) => {
          const phase = optionOr(status.phase, STREAMING_PHASES, 'thinking');
          setStreaming((s) => s ? { ...s, phase, activeToolName: status.name } : s);
        },
        onRetry: (retry) => {
          setStreaming((s) => s ? { ...s, retry } : s);
        },
        onToken: (token) => {
          setStreaming((s) => s ? { ...s, content: s.content + token, phase: 'responding', activeToolName: undefined, retry: undefined } : s);
        },
        onToolCall: (call) => {
          setStreaming((s) => s ? {
            ...s,
            retry: undefined,
            phase: 'tool_call',
            activeToolName: call.name,
            toolCalls: [...s.toolCalls, { id: call.id, name: call.name, arguments: call.arguments }],
          } : s);
        },
        onToolResult: (result) => {
          setStreaming((s) => s ? {
            ...s,
            toolCalls: s.toolCalls.map((tc) =>
              tc.id === result.id ? { ...tc, success: result.success, summary: result.summary } : tc,
            ),
          } : s);
        },
        /*
         * Der Server hat vor einem schreibenden Tool angehalten (T-415).
         * Dieser Stream endet gleich; die Entscheidung des Nutzers geht über
         * `resumeTool` an einen neuen Stream, der den Turn zu Ende führt.
         *
         * `void`, weil der Handler synchron ist: der Fortsetzungs-Stream darf
         * den aktuellen nicht blockieren, dessen Leseschleife gerade läuft.
         */
        onToolConfirm: (call) => {
          let parsed: Record<string, unknown>;
          try {
            const raw: unknown = call.arguments ? JSON.parse(call.arguments) : {};
            parsed = isRecord(raw) ? raw : {};
          } catch {
            parsed = {};
          }
          setStreaming((s) => s ? { ...s, phase: 'tool_call', activeToolName: call.name } : s);
          void confirmToolCall(call.name, parsed).then((approved) => {
            resumeRef.current(sessionId, call.id, approved, abort);
          });
        },
        onMetrics: (metrics) => {
          setStreaming((s) => s ? { ...s, metrics } : s);
        },
        onDone: () => {
          setStreaming((s) => {
            if (s) appendStreamed(s, streamedAssistantMessage(s));
            return null;
          });
        },
        onError: (message) => {
          setError(message);
          setRetryDraft(content);
          // Text streamed before the error stays visible (the server stores it
          // too); the error shows in the banner next to it (T-562).
          setStreaming((s) => {
            if (s && s.content.trim()) appendStreamed(s, streamedAssistantMessage(s));
            return null;
          });
        },
    }),
    [confirmToolCall, appendStreamed],
  );

  const runServerStream = useCallback(
    async (
      sessionId: string,
      content: string,
      attachmentIds: string[] | undefined,
      abort: AbortController,
      place: ChatPlaceInput,
      activeBriefingMode?: boolean,
    ) => {
      await api.chat.streamMessage(
        sessionId,
        content,
        attachmentIds,
        serverStreamHandlers(sessionId, content, abort),
        abort.signal,
        null,
        activeBriefingMode,
        undefined,
        undefined,
        place,
      );
    },
    [serverStreamHandlers],
  );

  /**
   * Setzt einen im Server-Modus angehaltenen Turn fort (T-415).
   *
   * Derselbe Ereignisstrom wie beim ursprünglichen Aufruf — deshalb dieselben
   * Handler. Hält der fortgesetzte Turn erneut an (zweites schreibendes Tool im
   * selben Durchlauf), greift `onToolConfirm` wieder und die Kette setzt sich
   * fort, bis nichts mehr zu bestätigen ist.
   */
  const resumeServerStream = useCallback(
    (sessionId: string, callId: string, approved: boolean, abort: AbortController) => {
      void api.chat
        .resumeTool(sessionId, { callId, approved }, serverStreamHandlers(sessionId, '', abort), abort.signal)
        .catch((err: unknown) => {
          if (isAbortError(err) || abort.signal.aborted) return;
          setError(isTurnInProgress(err) ? t('chat.turnInProgress') : errorMessage(err, t('common.error')));
          setStreaming(null);
        });
    },
    [serverStreamHandlers, t],
  );

  useEffect(() => {
    resumeRef.current = resumeServerStream;
  }, [resumeServerStream]);

  const runBrowserStream = useCallback(
    async (
      sessionId: string,
      content: string,
      attachmentIds: string[] | undefined,
      abort: AbortController,
      llm: UserLlmConfig,
      place: ChatPlaceInput,
      activeBriefingMode?: boolean,
    ) => {
      if (!llm.endpoint?.trim() || !llm.model?.trim()) {
        throw new Error(t('chat.browserMissingConfig'));
      }
      setStreaming((s) => s ? { ...s, phase: 'context' } : s);
      // One place for the whole turn: prepare, tool calls and persist must agree.
      const prep = await api.chat.prepareMessage(sessionId, content, attachmentIds, null, activeBriefingMode, place);
      const requestStart = Date.now();
      let firstTokenTs: number | null = null;
      setStreaming((s) => s ? { ...s, contextRefs: prep.contextRefs, phase: 'thinking', browserStartMs: requestStart } : s);

      const conversation: BrowserLlmMessage[] = prep.messages.map((m) => ({
        role: m.role,
        content: m.content,
      }));
      let fullResponse = '';
      const persistedToolCalls: ChatToolCallRecord[] = [];
      const maxIter = prep.toolsEnabled ? Math.max(1, prep.toolsMaxIterations) : 1;

      for (let iter = 0; iter < maxIter; iter++) {
        if (abort.signal.aborted) break;
        const pendingToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
        let iterContent = '';
        let finishReason: 'stop' | 'tool_calls' | 'length' | 'other' = 'other';

        for await (const event of streamBrowserLlm({
          endpoint: llm.endpoint,
          model: llm.model,
          apiKey: llm.apiKey,
          messages: conversation,
          tools: prep.tools,
          temperature: prep.temperature,
          maxTokens: prep.maxTokens,
          signal: abort.signal,
        })) {
          if (abort.signal.aborted) break;
          if (event.type === 'token') {
            if (firstTokenTs === null) firstTokenTs = Date.now();
            iterContent += event.content;
            fullResponse += event.content;
            setStreaming((s) => s ? {
              ...s,
              content: s.content + event.content,
              phase: 'responding',
              activeToolName: undefined,
              browserFirstTokenMs: s.browserFirstTokenMs ?? firstTokenTs ?? undefined,
            } : s);
          } else if (event.type === 'tool_call') {
            pendingToolCalls.push({ id: event.id, name: event.name, arguments: event.arguments });
          } else if (event.type === 'finish') {
            finishReason = event.reason;
          }
        }

        if (abort.signal.aborted) break;
        if (finishReason !== 'tool_calls' || pendingToolCalls.length === 0) break;

        // Assistant turn carrying the tool_calls (content may be empty).
        // Canonicalize arguments so strict providers don't 400 on iteration 2.
        conversation.push({
          role: 'assistant',
          content: iterContent,
          tool_calls: pendingToolCalls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: canonicalizeJsonArgs(tc.arguments) },
          })),
        });

        for (const tc of pendingToolCalls) {
          if (abort.signal.aborted) break;
          setStreaming((s) => s ? {
            ...s,
            phase: 'tool_call',
            activeToolName: tc.name,
            toolCalls: [...s.toolCalls, { id: tc.id, name: tc.name, arguments: tc.arguments }],
          } : s);

          /*
           * Die Argumente kommen vom Modell, nicht von uns. Vorher behauptete
           * ein Cast `Record<string, unknown>` — bei `"null"`, `"42"` oder
           * `"[]"` (alles gueltiges JSON, das Modelle real emittieren) waere
           * dieser Nicht-Objekt-Wert als `arguments` an die Tool-API gegangen.
           * `isRecord` prueft, was der Cast nur behauptet hat.
           */
          let parsedArgs: Record<string, unknown>;
          try {
            const parsed: unknown = tc.arguments ? JSON.parse(tc.arguments) : {};
            parsedArgs = isRecord(parsed) ? parsed : {};
          } catch {
            parsedArgs = {};
          }
          const approved = await confirmToolCall(tc.name, parsedArgs);
          if (!approved) {
            // Abgelehnt: dem Modell als Ergebnis zurückmelden, nicht
            // verschweigen. Ohne `tool`-Antwort auf einen `tool_call` bricht
            // der nächste Durchlauf beim Provider ab.
            const rejection = t('chat.toolConfirm.rejectedResult');
            setStreaming((s) => s ? {
              ...s,
              toolCalls: s.toolCalls.map((tcUi) =>
                tcUi.id === tc.id ? { ...tcUi, success: false, summary: rejection } : tcUi,
              ),
            } : s);
            conversation.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: rejection,
            });
            persistedToolCalls.push({
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
              result: rejection,
              success: false,
              error: rejection,
            });
            continue;
          }

          const result = await api.chat.executeTool(sessionId, {
            name: tc.name,
            projectId: prep.projectId,
            arguments: parsedArgs,
            place,
          });
          setStreaming((s) => s ? {
            ...s,
            toolCalls: s.toolCalls.map((tcUi) =>
              tcUi.id === tc.id ? { ...tcUi, success: result.success, summary: result.summary } : tcUi,
            ),
          } : s);
          conversation.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: result.content,
          });
          persistedToolCalls.push({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
            result: result.content,
            success: result.success,
            error: result.error,
          });
        }
      }

      if (abort.signal.aborted) return;

      const endTs = Date.now();
      const metrics: ChatResponseMetrics | undefined = fullResponse.trim()
        ? (() => {
            const outputTokens = Math.max(1, Math.round(fullResponse.length / 4));
            const durationMs = Math.max(1, endTs - requestStart);
            const firstTokenMs = firstTokenTs != null ? firstTokenTs - requestStart : undefined;
            const generationMs = firstTokenMs != null ? Math.max(1, durationMs - firstTokenMs) : durationMs;
            const tokensPerSecond = Math.round((outputTokens / generationMs) * 1000 * 10) / 10;
            return {
              outputTokens,
              durationMs,
              firstTokenMs,
              tokensPerSecond,
              totalDurationMs: persistedToolCalls.length > 0 ? durationMs : undefined,
              estimated: true,
            };
          })()
        : undefined;

      if (fullResponse.trim()) {
        await api.chat.persistMessage(sessionId, {
          userContent: content,
          assistantContent: fullResponse,
          contextRefs: prep.contextRefs,
          toolCalls: persistedToolCalls.length > 0 ? persistedToolCalls : undefined,
          attachmentIds,
          metrics,
          browserEndpointUrl: llm.endpoint,
          browserModel: llm.model,
          place,
        });
        setStreaming((s) => {
          if (!s) return null;
          appendStreamed(s, {
            role: 'assistant',
            content: s.content,
            timestamp: new Date().toISOString(),
            contextUsed: s.contextRefs.length > 0 ? s.contextRefs : undefined,
            toolCalls: persistedToolCalls.length > 0 ? persistedToolCalls : undefined,
            metrics,
          });
          return null;
        });
      } else {
        // Persist the user message even if the assistant produced nothing,
        // so it stays in the session.
        await api.chat.persistMessage(sessionId, {
          userContent: content,
          attachmentIds,
          browserEndpointUrl: llm.endpoint,
          browserModel: llm.model,
          place,
        });
        setStreaming(null);
      }
    },
    // `confirmToolCall` ist `useCallback`-stabil (haengt nur an `writeTools`,
    // das sich einmal beim Laden der Konfiguration aendert) — als Dependency
    // also unbedenklich, keine Neuerzeugung pro Render.
    [t, confirmToolCall, appendStreamed],
  );

  const sendMessage = useCallback(async () => {
    if (!draft.trim() || streaming) return;
    // Block send while any upload is still in flight — avoids racing against
    // an attachment that isn't persisted yet.
    if (pendingAttachments.some((p) => p.status === 'uploading')) {
      setError(t('chat.attachUploadInProgress'));
      return;
    }
    const content = draft.trim();
    // The place of this message: read from the URL now, never from state.
    const place = placeFromLocation(location.pathname, location.search);
    // Das Praedikat traegt die Verengung, die der `filter` vorher nur behauptet
    // hat: danach ist `attachmentId` ein `string`, kein `string | undefined`.
    const readyAttachments = pendingAttachments.filter(
      (p): p is PendingAttachment & { attachmentId: string } =>
        p.status === 'ready' && typeof p.attachmentId === 'string' && p.attachmentId.length > 0
        // Only files uploaded at this message's project (the backend refuses others).
        && p.projectId === place.projectId,
    );
    const attachmentIds = readyAttachments.map((p) => p.attachmentId);
    const attachmentRefsForUi: ChatAttachmentRef[] | undefined = readyAttachments.length > 0
      ? readyAttachments.map((p) => ({
          attachmentId: p.attachmentId,
          fileName: p.file.name,
          size: p.file.size,
          kind: isImageFile(p.file) ? 'image' : 'text',
        }))
      : undefined;

    lastSentAttachmentsRef.current = readyAttachments;
    setDraft('');
    setError(null);
    setRetryDraft(null);
    setFallbackNotice(null);
    setHistoryOpen(false);

    // First message without a conversation: create the dock session now.
    let sessionId: string;
    try {
      sessionId = await ensureSession();
    } catch (err) {
      setError(errorMessage(err, t('common.error')));
      setRetryDraft(content);
      return;
    }
    clearPendingAttachments();

    // Optimistically append user message
    const messagePlace = labelledPlace(place);
    const userMsg: ChatMessage = {
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
      attachments: attachmentRefsForUi,
      ...(messagePlace ? { place: messagePlace } : {}),
    };
    setSession((prev) => prev
      ? { ...prev, messages: repeatsUnansweredQuestion(prev.messages, userMsg) ? prev.messages : [...prev.messages, userMsg] }
      : prev);

    const abort = new AbortController();
    abortRef.current = abort;
    setStreaming({ content: '', contextRefs: [], toolCalls: [], phase: 'queued', browserStartMs: Date.now() });

    const useBrowserMode = userLlm?.mode === 'browser';
    const fallbackAllowed = !!userLlm?.fallbackEnabled;
    const outgoingAttachmentIds = attachmentIds.length > 0 ? attachmentIds : undefined;
    const activeBriefing = briefingActive;

    try {
      if (useBrowserMode && userLlm) {
        try {
          await runBrowserStream(sessionId, content, outgoingAttachmentIds, abort, userLlm, place, activeBriefing);
        } catch (err) {
          if (isAbortError(err) || abort.signal.aborted) {
            throw err;
          }
          // Another turn of this conversation runs (T-561): the server would refuse too.
          if (!fallbackAllowed || isTurnInProgress(err)) {
            throw err;
          }
          // Reset streaming state and replay against the server-side LLM
          const detail = err instanceof Error ? err.message : String(err);
          setFallbackNotice(`${t('chat.browserFallbackUsed')} (${detail})`);
          setStreaming({ content: '', contextRefs: [], toolCalls: [], phase: 'queued', browserStartMs: Date.now() });
          await runServerStream(sessionId, content, outgoingAttachmentIds, abort, place, activeBriefing);
        }
      } else {
        await runServerStream(sessionId, content, outgoingAttachmentIds, abort, place, activeBriefing);
      }
    } catch (err) {
      if (isTurnInProgress(err)) {
        // Refused before anything was stored (T-561): the question leaves the list
        // again; "Erneut senden" brings it back with its attachments.
        setSession((prev) => (prev ? { ...prev, messages: prev.messages.filter((m) => m !== userMsg) } : prev));
        setError(t('chat.turnInProgress'));
        setRetryDraft(content);
      } else if (!isAbortError(err)) {
        setError(err instanceof Error ? err.message : 'Stream failed');
        setRetryDraft(content);
      }
      setStreaming(null);
    } finally {
      if (abortRef.current === abort) abortRef.current = null;
    }
  }, [draft, streaming, location.pathname, location.search, ensureSession, clearPendingAttachments, labelledPlace, userLlm, runBrowserStream, runServerStream, pendingAttachments, briefingActive, t]);

  const stopStream = useCallback(() => {
    abortRef.current?.abort();
    setStreaming((s) => {
      if (!s) return null;
      if (s.content.trim()) {
        appendStreamed(s, {
          role: 'assistant',
          content: s.content + ' …',
          timestamp: new Date().toISOString(),
          contextUsed: s.contextRefs.length > 0 ? s.contextRefs : undefined,
        });
      }
      return null;
    });
  }, [appendStreamed]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // `sendMessage` meldet eigene Fehler ueber `setError`.
      void sendMessage();
    }
  };

  // Don't render on login page
  if (location.pathname === '/login') return null;
  // Don't render anything when the feature is globally disabled
  if (!featureEnabled) return null;

  return (
    <>
      {/* Floating Button */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-6 right-6 z-50 bg-violet-600 hover:bg-violet-500 text-white rounded-full shadow-lg shadow-violet-900/40 p-3 transition-transform hover:scale-105 glow-violet"
          aria-label={t('chat.open')}
          title={t('chat.open')}
          style={{ bottom: 'max(1.5rem, var(--sab))', right: 'max(1.5rem, var(--sar))' }}
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </button>
      )}

      {/* Dock */}
      <div
        className={`fixed top-0 right-0 z-50 h-full w-full bg-gray-900 border-l border-gray-800 shadow-2xl flex flex-col ${
          resizing ? '' : 'transition-transform duration-200'
        } ${open ? 'translate-x-0' : 'translate-x-full pointer-events-none'}`}
        style={{
          paddingTop: 'var(--sat)',
          paddingBottom: 'var(--sab)',
          // Only apply explicit width on sm+ screens — rely on Tailwind responsive via max-width
          maxWidth: '100%',
          width: `min(100%, ${dockWidth}px)`,
        }}
        aria-hidden={!open}
      >
        {/* Resize handle (desktop only) */}
        <div
          className="hidden sm:block absolute top-0 left-0 h-full w-1.5 cursor-col-resize group hover:bg-violet-600/30 z-10"
          onMouseDown={startResize}
          onDoubleClick={resetWidth}
          title={t('chat.resize')}
          aria-label={t('chat.resize')}
        >
          <div className="w-px h-full mx-auto bg-gray-800 group-hover:bg-violet-500/60 transition-colors" />
        </div>
        {/* Header */}
        <div className="border-b border-gray-800 px-4 py-3 flex items-center gap-2">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4 text-violet-400">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          <h2 className="text-sm font-semibold text-gray-200 flex-1">{t('chat.title')}</h2>
          {userLlm?.mode === 'browser' && (
            <span
              className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded-sm bg-cyan-900/40 text-cyan-300 border border-cyan-800/60"
              title={t('chat.modeBadgeTitle', { mode: t('chat.modeBrowser') })}
            >
              {t('chat.modeBrowser')}
            </span>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="text-gray-500 hover:text-gray-300 p-1"
            aria-label={t('common.close')}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Body */}
        {configured === false ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
            <div className="text-gray-400 text-sm">{t('chat.notConfigured')}</div>
            <Link
              to="/settings"
              onClick={() => setOpen(false)}
              className="text-cyan-400 hover:text-cyan-300 text-sm"
            >
              {t('chat.goToSettings')}
            </Link>
          </div>
        ) : (
          <>
            {/* Place of the next message + conversation controls */}
            <div className="border-b border-gray-800 px-3 py-1.5 flex items-center gap-2 bg-gray-900/50">
              <span
                className="flex-1 min-w-0 truncate text-xs text-gray-400"
                title={currentPlaceText ? t('chat.contextLine', { place: currentPlaceText }) : t('chat.contextNone')}
              >
                {currentPlaceText ? t('chat.contextLine', { place: currentPlaceText }) : t('chat.contextNone')}
              </span>
              <button
                type="button"
                title={t('chat.history')}
                aria-label={t('chat.history')}
                aria-expanded={historyOpen}
                disabled={!!streaming}
                className={`rounded-sm p-1 hover:bg-gray-800 hover:text-gray-200 disabled:opacity-40 ${historyOpen ? 'text-cyan-400' : 'text-gray-400'}`}
                onClick={toggleHistory}
              >
                <History size={14} />
              </button>
              <button
                type="button"
                title={t('chat.newConversation')}
                aria-label={t('chat.newConversation')}
                disabled={!!streaming}
                className="rounded-sm p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-200 disabled:opacity-40"
                onClick={newConversation}
              >
                <MessageSquarePlus size={14} />
              </button>
            </div>
            {historyOpen && !streaming && (
              <ChatSessionList
                sessions={historyShown}
                activeId={session?._id}
                onOpen={(id) => { void openConversation(id); }}
                onDelete={deleteConversation}
                renderSubtitle={(s) => s.lastPlaceLabel}
                labels={{
                  loading: t('common.loading'),
                  empty: t('chat.historyEmpty'),
                  untitled: t('chat.untitled'),
                  delete: t('common.delete'),
                  deleteConfirm: t('chat.deleteConfirm'),
                  cancel: t('common.cancel'),
                }}
              />
            )}

            {/* Messages */}
            <div
              className="flex-1 overflow-y-auto px-3 py-3 space-y-3"
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
            >
              {(!session || session.messages.length === 0) && !loadingSession && (
                <div className="text-gray-600 text-xs text-center py-12">
                  {t('chat.startPrompt')}
                </div>
              )}
              {loadingSession && (
                <div className="text-gray-600 text-xs text-center py-12">{t('common.loading')}</div>
              )}
              {session && placeLabelledMessages(session, t).map(({ message, placeLabel }, idx) => (
                <MessageBubble key={idx} message={message} placeLabel={placeLabel} internalLinks />
              ))}
              {streaming && (
                <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3">
                  {streaming.toolCalls.length > 0 && (
                    <div className="mb-2 space-y-1">
                      {streaming.toolCalls.map((tc) => (
                        <ToolCallRow key={tc.id} call={tc} />
                      ))}
                    </div>
                  )}
                  <div className="text-gray-200 text-sm">
                    {streaming.content ? (
                      <Markdown internalLinks>{streaming.content}</Markdown>
                    ) : (
                      <StreamingActivity phase={streaming.phase} activeToolName={streaming.activeToolName} />
                    )}
                  </div>
                  {streaming.retry && (
                    <div className="mt-2 text-[11px] text-amber-300/80" title={streaming.retry.reason}>
                      {t(streaming.retry.failover ? 'chat.streamRetryFailover' : 'chat.streamRetry', {
                        attempt: streaming.retry.attempt,
                        max: streaming.retry.maxAttempts,
                      })}
                    </div>
                  )}
                  {streaming.metrics && <MetricsBadge metrics={streaming.metrics} />}
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Fallback notice */}
            {fallbackNotice && (
              <div className="px-3 py-2 border-t border-amber-900/40 bg-amber-900/20 text-amber-200 text-xs flex items-center justify-between gap-2">
                <span className="truncate">{fallbackNotice}</span>
                <button type="button" onClick={() => setFallbackNotice(null)} className="text-amber-300 hover:text-amber-100 shrink-0">×</button>
              </div>
            )}

            {/* Error */}
            {error && (
              <div className="px-3 py-2 border-t border-red-900/40 bg-red-900/20 text-red-300 text-xs flex items-center justify-between gap-2">
                <span className="truncate">{error}</span>
                <div className="flex items-center gap-2 shrink-0">
                  {retryDraft && (
                    <button
                      type="button"
                      onClick={() => {
                        setDraft(retryDraft);
                        // Same attachments again (preview URLs were revoked on send).
                        const resend = lastSentAttachmentsRef.current;
                        setPendingAttachments((prev) => [
                          ...prev,
                          ...resend
                            .filter((p) => !prev.some((q) => q.attachmentId === p.attachmentId))
                            .map((p) => ({
                              ...p,
                              tempId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                              objectUrl: isImageFile(p.file) ? URL.createObjectURL(p.file) : undefined,
                            })),
                        ]);
                        setError(null);
                        setRetryDraft(null);
                        setTimeout(() => textareaRef.current?.focus(), 0);
                      }}
                      className="text-red-200 hover:text-white underline underline-offset-2"
                    >
                      {t('chat.retry')}
                    </button>
                  )}
                  <button type="button" onClick={() => setError(null)} className="text-red-400 hover:text-red-200">×</button>
                </div>
              </div>
            )}

            {/* Input */}
            <div
              className={`border-t p-3 relative transition-colors ${
                dragActive ? 'border-violet-500 bg-violet-900/10' : 'border-gray-800'
              }`}
              onDragEnter={(e) => {
                if (!attachAllowed || streaming || loadingSession) return;
                e.preventDefault();
                setDragActive(true);
              }}
              onDragOver={(e) => {
                if (!attachAllowed || streaming || loadingSession) return;
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={(e) => {
                // Only clear when leaving the wrapper, not moving between children
                if (e.currentTarget === e.target) setDragActive(false);
              }}
              onDrop={(e) => {
                if (!attachAllowed || streaming || loadingSession) return;
                e.preventDefault();
                setDragActive(false);
                if (e.dataTransfer.files?.length) {
                  // Fehler landen pro Datei im `status: 'error'` des Chips.
                  void uploadFiles(e.dataTransfer.files);
                }
              }}
            >
              {dragActive && (
                <div className="absolute inset-0 flex items-center justify-center rounded-sm bg-violet-900/30 border-2 border-dashed border-violet-400 pointer-events-none z-10">
                  <span className="text-violet-200 text-sm">📎 {t('chat.attachDropHere')}</span>
                </div>
              )}

              {noVisionBanner && (
                <div className="mb-2 px-2 py-1.5 rounded-sm text-xs text-amber-200 bg-amber-900/20 border border-amber-800/40">
                  ⚠ {t('chat.attachNoVisionEndpoint')}
                </div>
              )}

              {pendingAttachments.length > 0 && (
                <div className="flex gap-1.5 flex-wrap mb-2">
                  {pendingAttachments.map((p) => {
                    const isImg = isImageFile(p.file);
                    return (
                      <div
                        key={p.tempId}
                        className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs border ${
                          p.status === 'error'
                            ? 'bg-red-900/30 border-red-800 text-red-200'
                            : p.status === 'uploading'
                              ? 'bg-gray-800 border-gray-700 text-gray-400'
                              : 'bg-emerald-900/20 border-emerald-800/50 text-emerald-200'
                        }`}
                        title={p.error || `${(p.file.size / 1024).toFixed(1)} KB`}
                      >
                        {isImg && p.objectUrl ? (
                          <img
                            src={p.objectUrl}
                            alt={p.file.name}
                            className={`w-8 h-8 object-cover rounded-sm ${p.status === 'uploading' ? 'opacity-50' : ''}`}
                          />
                        ) : (
                          <>
                            {p.status === 'uploading' && <span className="animate-pulse">⏳</span>}
                            {p.status === 'ready' && <span>📎</span>}
                            {p.status === 'error' && <span>⚠</span>}
                          </>
                        )}
                        <span className="font-mono truncate max-w-[180px]">{p.file.name}</span>
                        <button
                          type="button"
                          onClick={() => removePendingAttachment(p.tempId)}
                          className="ml-1 opacity-60 hover:opacity-100"
                          aria-label={t('chat.attachRemove')}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {briefingActive && (
                <div className="mb-2 px-3 py-2 text-xs bg-violet-900/20 border border-violet-800/40 rounded-sm text-violet-300">
                  {t('chat.briefingMode.banner')}
                </div>
              )}
              <div className="flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={CHAT_ATTACHMENT_ACCEPT}
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) void uploadFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={!attachAllowed || !!streaming || loadingSession}
                  className="shrink-0 w-9 h-9 flex items-center justify-center rounded-sm bg-gray-800 border border-gray-700 text-gray-300 hover:bg-gray-700 hover:text-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                  title={attachAllowed ? t('chat.attachFile') : t('chat.attachNeedsProject')}
                  aria-label={t('chat.attachFile')}
                >
                  📎
                </button>
                <textarea
                  ref={textareaRef}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onKeyDown}
                  onPaste={(e) => {
                    if (!attachAllowed || streaming || loadingSession) return;
                    const items = e.clipboardData?.items;
                    if (!items) return;
                    const imageFiles: File[] = [];
                    for (let i = 0; i < items.length; i++) {
                      const item = items[i];
                      if (item.kind === 'file' && item.type.startsWith('image/')) {
                        const f = item.getAsFile();
                        if (f) imageFiles.push(f);
                      }
                    }
                    if (imageFiles.length > 0) {
                      e.preventDefault();
                      void uploadFiles(imageFiles);
                    }
                  }}
                  placeholder={t('chat.inputPlaceholder')}
                  disabled={!!streaming || loadingSession}
                  rows={2}
                  className="flex-1 bg-gray-800 border border-gray-700 text-gray-200 rounded-sm px-3 py-2 text-sm resize-none focus:outline-hidden focus:ring-1 focus:ring-violet-500 disabled:opacity-50"
                />
                {briefingAllowed && (
                <button
                  type="button"
                  onClick={() => setBriefingMode((v) => !v)}
                  className={`shrink-0 w-9 h-9 flex items-center justify-center rounded border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                    briefingActive
                      ? 'bg-violet-900/40 border-violet-700 text-violet-300'
                      : 'bg-gray-800 border-gray-700 text-gray-400 hover:bg-gray-700 hover:text-gray-200'
                  }`}
                  aria-label={t('chat.briefingMode.toggle')}
                  title={briefingActive ? t('chat.briefingMode.tooltipOn') : t('chat.briefingMode.tooltipOff')}
                >
                  <Sparkles className="w-4 h-4" />
                </button>
                )}
                {streaming ? (
                  <Button variant="danger" size="md" onClick={stopStream}>
                    {t('chat.stop')}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="md"
                    onClick={() => { void sendMessage(); }}
                    disabled={!draft.trim() || loadingSession}
                  >
                    {t('chat.send')}
                  </Button>
                )}
              </div>
              <div className="text-xs text-gray-600 mt-1.5 flex justify-between">
                <span>{t('chat.inputHint')}</span>
                {session && <span className="text-gray-700">{session.messages.filter((m) => m.role !== 'system').length} {t('chat.messages')}</span>}
              </div>
            </div>
          </>
        )}
      </div>

      {/*
        Bestätigung vor schreibenden Tools (T-415). Ausserhalb des Dock-Divs,
        damit der Dialog nicht von dessen Overflow beschnitten wird.
      */}
      {pendingConfirm && (
        <ToolConfirmDialog
          toolName={pendingConfirm.name}
          args={pendingConfirm.args}
          onConfirm={() => {
            pendingConfirm.resolve(true);
            setPendingConfirm(null);
          }}
          onCancel={() => {
            pendingConfirm.resolve(false);
            setPendingConfirm(null);
          }}
        />
      )}
    </>
  );
}

export function StreamingActivity({
  phase,
  activeToolName,
  label: labelOverride,
}: {
  phase: StreamingPhase;
  activeToolName?: string;
  /** Replaces the phase text (the IDE agent shows "model is thinking" after a silent wait). */
  label?: string;
}) {
  const { t } = useTranslation();
  const label = labelOverride ?? (phase === 'tool_call' && activeToolName
    ? t(streamingStatusKey(phase), { tool: activeToolName })
    : t(streamingStatusKey(phase)));

  return (
    <div className="inline-flex items-center gap-2 rounded-full border border-violet-800/40 bg-gray-900/60 px-3 py-1.5 text-xs text-gray-400 shadow-[0_0_24px_rgba(124,58,237,0.08)]">
      <span className="relative flex h-4 w-4 items-center justify-center">
        <span className="absolute h-4 w-4 rounded-full bg-violet-500/20 animate-ping" />
        <span className="h-2 w-2 rounded-full bg-cyan-300 shadow-[0_0_12px_rgba(103,232,249,0.7)]" />
      </span>
      <span>{label}</span>
      <span className="flex gap-0.5" aria-hidden="true">
        <span className="h-1 w-1 rounded-full bg-violet-300 animate-bounce [animation-delay:-0.2s]" />
        <span className="h-1 w-1 rounded-full bg-violet-300 animate-bounce [animation-delay:-0.1s]" />
        <span className="h-1 w-1 rounded-full bg-violet-300 animate-bounce" />
      </span>
    </div>
  );
}

export function MessageBubble({
  message,
  extra,
  placeLabel,
  internalLinks = false,
}: {
  message: ChatMessage;
  extra?: ReactNode;
  /** Small place hint next to the sender (dock: where the question was asked). */
  placeLabel?: string;
  /** Turns `/open/…` links and context hits into router links. */
  internalLinks?: boolean;
}) {
  const { t } = useTranslation();
  const isUser = message.role === 'user';
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={`${isUser ? 'bg-violet-900/20 border-violet-800/60' : 'bg-gray-800/60 border-gray-700'} border rounded-lg p-3`}>
      <div className="flex items-center justify-between mb-1.5">
        <span className={`text-xs font-medium ${isUser ? 'text-violet-300' : 'text-cyan-400'}`}>
          {isUser ? t('chat.you') : t('chat.assistant')}
          {placeLabel && (
            <span className="ml-2 font-normal text-[10px] text-gray-500" title={t('chat.placeHint')}>
              {placeLabel}
            </span>
          )}
        </span>
        <button
          type="button"
          onClick={() => { void navigator.clipboard.writeText(message.content); }}
          className="text-xs text-gray-600 hover:text-gray-400"
          title={t('common.copy')}
        >
          ⧉
        </button>
      </div>
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="mb-2 space-y-1">
          {message.toolCalls.map((tc) => (
            <ToolCallRow
              key={tc.id}
              call={{
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
                success: tc.success,
                summary: tc.error ?? undefined,
                result: tc.result,
              }}
            />
          ))}
        </div>
      )}
      {extra && <div className="mb-2">{extra}</div>}
      {(message.content.trim() !== '' || !extra) && (
        <div className="text-gray-200 text-sm">
          <Markdown internalLinks={internalLinks}>{message.content}</Markdown>
        </div>
      )}
      {message.attachments && message.attachments.length > 0 && (
        <div className="mt-2 pt-2 border-t border-gray-700/60 flex flex-wrap gap-1.5">
          {message.attachments.map((att) => {
            const isImg = att.kind === 'image';
            // downloadUrl hängt `?token=` an (H-25): <img> und <a> senden keinen
            // Authorization-Header, die nackte Route lieferte mit aktivierter
            // Auth 401 — kaputte Thumbnails, Tabs mit JSON-Fehler.
            const href = api.attachments.downloadUrl(att.attachmentId);
            if (isImg) {
              return (
                <a
                  key={att.attachmentId}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block"
                  title={att.fileName}
                >
                  <ChatAttachmentImage src={href} alt={att.fileName} />
                </a>
              );
            }
            return (
              <a
                key={att.attachmentId}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm text-xs bg-gray-900/70 border border-gray-700 text-gray-300 hover:text-gray-100 hover:border-gray-600 font-mono"
                title={`${(att.size / 1024).toFixed(1)} KB${att.extractedLength ? ` · ${att.extractedLength} chars eingebunden` : ''}`}
              >
                📎 {att.fileName}
              </a>
            );
          })}
        </div>
      )}
      {message.contextUsed && message.contextUsed.length > 0 && (
        <div className="mt-2 pt-2 border-t border-gray-700/60">
          <button
            type="button"
            onClick={() => setExpanded((x) => !x)}
            className="text-xs text-gray-500 hover:text-gray-300"
          >
            {expanded ? '▾' : '▸'} {t('chat.contextUsed', { count: message.contextUsed.length })}
          </button>
          {expanded && <ContextRefs refs={message.contextUsed} linked={internalLinks} />}
        </div>
      )}
      {message.metrics && <MetricsBadge metrics={message.metrics} />}
    </div>
  );
}

function MetricsBadge({ metrics }: { metrics: ChatResponseMetrics }) {
  const { t } = useTranslation();
  const tps = metrics.tokensPerSecond;
  const totalSec = (metrics.totalDurationMs ?? metrics.durationMs) / 1000;
  const ttfMs = metrics.firstTokenMs;
  const prefix = metrics.estimated ? '≈ ' : '';
  return (
    <div
      className="mt-2 inline-flex items-center gap-1.5 text-[10px] text-gray-500 font-mono"
      title={t('chat.metricsTitle', {
        outputTokens: metrics.outputTokens,
        durationMs: metrics.durationMs,
        firstTokenMs: ttfMs ?? '—',
        estimated: metrics.estimated ? t('chat.metricsEstimated') : t('chat.metricsExact'),
      })}
    >
      <span className="px-1.5 py-0.5 rounded-sm border border-violet-900/40 bg-violet-950/30 text-violet-300">
        {prefix}{tps} {t('chat.metricsTokensPerSec')}
      </span>
      <span className="text-gray-600">{totalSec.toFixed(1)} s</span>
      {ttfMs != null && metrics.totalDurationMs && metrics.totalDurationMs !== metrics.durationMs && (
        <span className="text-gray-700">· {t('chat.metricsTotal')} {(metrics.totalDurationMs / 1000).toFixed(1)} s</span>
      )}
    </div>
  );
}

function ToolCallRow({
  call,
}: {
  call: StreamingToolCall & { result?: string };
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const pending = call.success === undefined;
  const failed = call.success === false;

  let prettyArgs = call.arguments;
  try {
    prettyArgs = JSON.stringify(JSON.parse(call.arguments), null, 2);
  } catch {
    /* keep as-is */
  }

  return (
    <div className={`text-xs rounded border px-2 py-1 ${
      failed ? 'border-red-800/60 bg-red-900/20' : pending ? 'border-amber-800/60 bg-amber-900/10' : 'border-gray-700 bg-gray-900/60'
    }`}>
      <button
        type="button"
        onClick={() => setExpanded((x) => !x)}
        className="w-full flex items-center gap-2 text-left"
      >
        <span className={failed ? 'text-red-400' : pending ? 'text-amber-400' : 'text-green-400'}>
          {pending ? '⟳' : failed ? '✗' : '✓'}
        </span>
        <span className="font-mono text-gray-300">{call.name}</span>
        <span className="text-gray-500 truncate flex-1">
          {call.summary ?? (pending ? t('chat.toolRunning') : '')}
        </span>
        <span className="text-gray-600">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="mt-1 space-y-1">
          <pre className="text-gray-400 font-mono text-[10px] bg-gray-900 rounded-sm p-1.5 overflow-x-auto whitespace-pre-wrap break-all">
            {prettyArgs}
          </pre>
          {call.result && (
            <pre className="text-gray-500 font-mono text-[10px] bg-gray-900 rounded-sm p-1.5 overflow-x-auto whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
              {call.result.length > 1000 ? call.result.slice(0, 1000) + '…' : call.result}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function ContextRefs({ refs, linked = false }: { refs: ChatContextRef[]; linked?: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className="mt-1.5 space-y-0.5 text-xs text-gray-500">
      {refs.map((r, i) => {
        const href = `/open/${r.entity}/${r.entityId}`;
        const title = r.title || t('chat.untitled');
        return (
        <li key={i} className="truncate">
          <span className="text-gray-600">[{r.entity}]</span>{' '}
          {linked && parseOpenLink(href) ? (
            <Link to={href} className="text-cyan-400 hover:underline">
              {title}
            </Link>
          ) : (
            <span className="text-gray-400">{title}</span>
          )}
          {typeof r.score === 'number' && (
            <span className="text-gray-700"> · {Math.round(r.score * 100)}%</span>
          )}
        </li>
        );
      })}
    </ul>
  );
}
