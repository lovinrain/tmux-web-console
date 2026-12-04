import { foldWorkspaceTabs, normalizeWorkspaceTabFolds, sameWorkspaceTabFolds, unfoldWorkspaceTabs, withWorkspaceTabFolds, type WorkspaceTabFold } from "./workspaceFolds";
import { workspaceHref, workspaceSearchFromLocation } from "./workspaceUrl";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ApiRequestError,
  BASE_PATH,
  createSession,
  createWorkspace,
  saveCallbackGroup,
  deleteCallbackGroup,
  forgetRecoverableSession,
  undoForgetRecoverableSession,
  getGlobalCallbackSessions,
  getWorkspace,
  listSessions,
  preArchiveSession,
  recordClosedSessionTab,
  recreateSession,
  renameSession,
  replaceGlobalCallbackSessions,
  reviewGlobalCallbackSession,
  reviewCallbackMessage,
  setCallbackSessionHold,
  releaseUtilityTerminal,
  subscribeToCallbackSessions,
  subscribeToWorkspace,
  supportsWorkspaceVersionChecks,
  terminateSession,
  transferSessionToWorkspace,
  transferSessionsToWorkspace,
  updateSessionTitle,
  updateWorkspace,
  updateWorkspaceActivity,
  type GlobalCallbackSnapshot,
  type CallbackCustomGroup,
  type SaveCallbackGroupInput,
  type RecoverableSession,
  type SavedWorkspace,
  type WorkspacePaneLayout,
  type WorkspaceSessionTransferOperation,
  type WorkspaceSessionsTransferResult,
} from "./api";
import { useWorkspaceSeparators } from "./useWorkspaceSeparators";
import { useSessionNavigationHistory } from "./useSessionNavigationHistory";
import { useWorkspaceTabSearch } from "./useWorkspaceTabSearch";
import {
  isBareSessionIndexRoute,
  isKnownAppRoute,
  newSessionPath,
  paneLayoutPath,
  parseNewSessionRoute,
  parsePaneLayoutRoute,
  parseSessionRoute,
  sessionPath,
} from "./workspaceRoutes";
import { useSessionReadyAttention } from "./useSessionReadyAttention";
import { subscribeToSessionInventory } from "./sessionInventory";
import {
  ConsoleScreen,
  DEFAULT_CONSOLE_BAR_VISIBILITY,
  type ConsoleBar,
  type ConsoleBarVisibility,
  type MobileConsoleMode,
  type SessionRenameWarning,
} from "./components/ConsoleScreen";
import { SessionDashboard } from "./components/SessionDashboard";
import { EphemeralSessionScreen } from "./components/EphemeralSessionScreen";
import { WorkerTerminalScreen } from "./components/WorkerTerminalScreen";
import { ephemeralSessionHref, openEphemeralSessionTab } from "./ephemeralSession";
import { ForgetUndoNotifications, type ForgetUndoNotification } from "./components/ForgetUndoNotifications";
import { restoreForgottenWorkspaceSession, restoreForgottenPaneLayouts } from "./forgottenWorkspace";
import { DEFAULT_HISTORY_PANEL_WIDTH } from "./components/HistoryPanel";
import { NewSessionScreen } from "./components/NewSessionScreen";
import { BulkSessionActionsDialog, type BulkSessionAction, type BulkSessionTarget } from "./components/BulkSessionActionsDialog";
import { SessionWorkspaceTransferDialog } from "./components/SessionWorkspaceTransferDialog";
import { handoffRenamedSessionDraft } from "./components/InputBar";
import {
  WorkspaceRecreateDialog,
  type WorkspaceRecreateTarget,
} from "./components/WorkspaceRecreateDialog";
import { FLOATING_TERMINAL_STORAGE_PREFIX, newTemporaryTerminalKey } from "./floatingTerminalState";
import { useWorkspaceFoldActions } from "./useWorkspaceFoldActions";
import { ScopedStickyNotes } from "./components/ScopedStickyNotes";
import { WorkspaceTimer } from "./components/WorkspaceTimer";
import { HostPulse } from "./components/HostPulse";
import { WorkspaceCallbackList } from "./components/WorkspaceCallbackList";
import { mergeCallbackSnapshot } from "./callbackSnapshots";
import { useCallbackNotifications } from "./useCallbackNotifications";
import { CallbackNotifications } from "./components/CallbackNotifications";
import { WorkspaceQuickLinks } from "./components/WorkspaceQuickLinks";
import { WorkspacePaneBoard } from "./components/WorkspacePaneBoard";
import {
  SessionWorkspaceNavigation,
} from "./components/SessionWorkspaceNavigation";
import {
  WorkspaceTabSearchDialog,
} from "./components/workspaceNavigation/WorkspaceTabSearchDialog";
import {
  DEFAULT_DESKTOP_TAB_RAIL_WIDTH,
  clampDesktopTabRailWidth,
  isCompactWorkspaceViewport,
} from "./components/workspaceNavigation/viewport";
import {
  type OpenTabInNewWindowMode,
  type OpenTabInNewWindowResult,
  type WorkspaceTabOrientation,
  type WorkspacePersistenceState,
} from "./components/workspaceNavigation/types";
import { SnippetLibrary } from "./components/SnippetLibrary";
import {
  ShortcutSettingsProvider,
  matchesDirectShortcut,
  useShortcutSettings,
} from "./shortcutSettings";
import { ThemeProvider, useTheme } from "./theme";
import type { Session } from "./types";
import {
  loadWorkspaceMemory,
  observeSessionWorkspaces,
  persistWorkspaceMemory,
  recordWorkspaceLaunch,
  selectQuickSessionWorkspace,
} from "./newSessionWorkspaceMemory";
import {
  clearClosedWorkspaceHistory,
  closeWorkspaceSession,
  createSessionWorkspace,
  insertWorkspaceSessionAfter,
  isolatedWorkspaceSearch,
  moveWorkspaceTabGroup,
  normalizeWorkspaceParents,
  moveWorkspaceSession,
  moveWorkspaceSessions,
  reparentWorkspaceSession,
  workspaceSubtree,
  removeWorkspaceSession,
  removeWorkspaceTabGroup,
  renameWorkspaceSession,
  restoreWorkspaceTabs,
  workspaceFoldsFromSearch,
  sameWorkspaceParents,
  savedWorkspaceIdFromSearch,
  searchWithSavedWorkspaceId,
  searchWithWorkspaceState,
  setWorkspaceTabGroup,
  addWorkspaceTabsToGroup,
  setWorkspaceTabGroupCollapsed,
  sessionAfterClose,
  stableSortWorkspaceSessionsByWorkingState,
  visitWorkspaceSession,
  workspaceGroupsFromSearch,
  workspaceParentsFromSearch,
  workspaceTabsFromSearch,
  type SessionWorkspaceState,
  type WorkspaceTabGroup,
  type WorkspaceSessionParents,
} from "./workspaceState";
import {
  createWorkspacePaneLayout,
  reconcileWorkspacePaneLayouts,
  renameWorkspacePaneSession,
  replaceWorkspacePaneLayout,
  workspacePaneLeaves,
  workspacePaneSessions,
} from "./workspacePaneLayouts";
import { rebaseWorkspaceEdits } from "./workspaceSync";
import { forkSyncGroupFromSearch, type ForkSyncSelection } from "./forkSync";
import { useWorkspaceViews } from "./useWorkspaceViews";
import { useForkSync } from "./useForkSync";
import { ForkSyncControls } from "./components/ForkSyncControls";
import { readViewPreference, writeViewPreference, writeLocalViewPreference } from "./viewPreferences";

const CONSOLE_BAR_VISIBILITY_KEY = "muxdeck-console-bar-visibility";

function storedConsoleBars(): ConsoleBarVisibility {
  try {
    const stored: unknown = JSON.parse(readViewPreference(CONSOLE_BAR_VISIBILITY_KEY) ?? "null");
    if (stored && typeof stored === "object") {
      const bars = stored as Record<string, unknown>;
      if (typeof bars.sessionTabs === "boolean" && typeof bars.stagedInput === "boolean"
        && typeof bars.shortcuts === "boolean") return {
          header: typeof bars.header === "boolean" ? bars.header : true,
          sessionTabs: bars.sessionTabs,
          stagedInput: bars.stagedInput,
          shortcuts: bars.shortcuts,
        };
    }
  } catch { /* Use the normal bars if the tab-local snapshot is unavailable. */ }
  return DEFAULT_CONSOLE_BAR_VISIBILITY;
}

interface MuxLocation {
  path: string;
  search: string;
}

interface PendingForget extends ForgetUndoNotification {
  recoveryId: string;
  workspaceKey: string;
  savedWorkspaceId: string | null;
  workspace: SessionWorkspaceState;
  paneLayouts: WorkspacePaneLayout[];
  separatorBefore: boolean;
  separatorAfter: boolean;
  callback: boolean;
  restoreActive: boolean;
  pathAfterForget: string;
}

interface PendingRecentsNavigation {
  sessionName: string;
  sessionId?: string;
  replaceRestoredEntry?: boolean;
}

interface SessionRenameAlias {
  sessionId: string;
  nextName: string;
}

type SessionRenameAliases = Map<string, SessionRenameAlias[]>;

interface SessionHistoryBinding {
  name: string;
  sessionId?: string;
}

interface SessionHistoryBindings {
  route?: SessionHistoryBinding;
  tabs: SessionHistoryBinding[];
}

type SessionIdentity = Pick<
  Session,
  "id" | "created" | "serverStarted" | "serverPid"
>;

interface WorkspaceActivitySnapshot {
  workspaceId: string;
  tabs: string[];
  groups: WorkspaceTabGroup[];
  parents?: WorkspaceSessionParents;
  folds?: WorkspaceTabFold[];
  activeSession: string | null;
  sessionRevision: number;
  expectedUpdatedAt?: number;
}

type PendingWorkspaceSnapshot = Pick<SessionWorkspaceState, "openSessions" | "groups" | "parents" | "folds">;

interface ActiveWorkspaceIdentity {
  id: string;
  name: string;
  callbackSessions?: string[];
  separators?: string[];
  separatorsBefore?: string[];
  updatedAt?: number;
}

interface WorkspaceSyncProblem {
  kind: "load" | "save" | "detached" | "create";
  message: string;
}

type NewSessionViewToken = symbol;

interface RoutedNewSessionScreenProps {
  onCreated: (name: string, sessionId: string, viewToken: NewSessionViewToken) => void;
  onCancel: () => void;
  onActiveChange: (viewToken: NewSessionViewToken, active: boolean) => void;
  sessionNavigation: ReactNode;
  workspaceLoading: boolean;
  desktopTabOrientation: WorkspaceTabOrientation;
}

const FROM_DASHBOARD_KEY = "muxdeckFromDashboard";
const SNIPPETS_FROM_DASHBOARD_KEY = "muxdeckSnippetsFromDashboard";
const NEW_SESSION_RETURN_SESSION_KEY = "muxdeckNewSessionReturnSession";
const RECENTS_ENTRY_KEY = "muxdeckRecentsEntry";
const SESSION_BINDINGS_KEY = "muxdeckSessionBindings";
const DESKTOP_TAB_ORIENTATION_KEY = "muxdeck-desktop-tab-orientation";
const DESKTOP_TAB_RAIL_WIDTH_KEY = "muxdeck-desktop-tab-rail-width";
const DESKTOP_TAB_ACTIONS_VISIBLE_KEY = "muxdeck-desktop-tab-actions-visible";
const WORKSPACE_ACTIVITY_DEBOUNCE_MS = 400;
const TEMPORARY_CALLBACK_SESSIONS_PREFIX = "muxdeck.callback-sessions.v1:";

function normalizeCallbackSessions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  value.forEach((candidate) => {
    if (typeof candidate !== "string" || !candidate || seen.has(candidate)) return;
    seen.add(candidate);
    result.push(candidate);
  });
  return result;
}

function readTemporaryCallbackSessions(identity: string): string[] {
  try {
    const raw = window.localStorage.getItem(
      `${TEMPORARY_CALLBACK_SESSIONS_PREFIX}${identity}`,
    );
    return raw ? normalizeCallbackSessions(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function writeTemporaryCallbackSessions(identity: string, sessions: readonly string[]): void {
  try {
    if (sessions.length === 0) {
      window.localStorage.removeItem(`${TEMPORARY_CALLBACK_SESSIONS_PREFIX}${identity}`);
    } else {
      window.localStorage.setItem(
        `${TEMPORARY_CALLBACK_SESSIONS_PREFIX}${identity}`,
        JSON.stringify(sessions),
      );
    }
  } catch {
    // Temporary-workspace callback state is optional when storage is blocked.
  }
}

function storedDesktopTabOrientation(): WorkspaceTabOrientation {
  try {
    const stored = readViewPreference(DESKTOP_TAB_ORIENTATION_KEY);
    if (stored === "horizontal" || stored === "vertical") return stored;
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  return "horizontal";
}

function storedDesktopTabRailWidth(): number {
  try {
    const stored = readViewPreference(DESKTOP_TAB_RAIL_WIDTH_KEY);
    if (stored !== null && stored.trim() !== "") {
      const width = Number(stored);
      if (Number.isFinite(width)) return clampDesktopTabRailWidth(width);
    }
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  return DEFAULT_DESKTOP_TAB_RAIL_WIDTH;
}

function storedDesktopTabActionsVisible(): boolean {
  try {
    const stored = readViewPreference(DESKTOP_TAB_ACTIONS_VISIBLE_KEY);
    if (stored === "false") return false;
    if (stored === "true") return true;
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  return true;
}

function workspaceErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function sameWorkspaceActivity(
  left: WorkspaceActivitySnapshot | null,
  right: WorkspaceActivitySnapshot,
): boolean {
  return Boolean(
    left
    && left.workspaceId === right.workspaceId
    && left.sessionRevision === right.sessionRevision
    && left.activeSession === right.activeSession
    && left.tabs.length === right.tabs.length
    && left.tabs.every((tab, index) => tab === right.tabs[index])
    && sameWorkspaceGroups(left.groups, right.groups)
    && sameWorkspaceTabFolds(left.folds, right.folds)
    && sameWorkspaceParents(left.parents, right.parents),
  );
}

function sameWorkspaceGroups(
  left: readonly WorkspaceTabGroup[],
  right: readonly WorkspaceTabGroup[],
): boolean {
  return left.length === right.length && left.every((group, index) => {
    const other = right[index];
    return Boolean(
      other
      && group.id === other.id
      && group.name === other.name
      && group.color === other.color
      && group.collapsed === other.collapsed
      && group.tabs.length === other.tabs.length
      && group.tabs.every((tab, tabIndex) => tab === other.tabs[tabIndex]),
    );
  });
}

function sameWorkspaceStructure(
  left: Pick<SavedWorkspace, "tabs" | "groups" | "parents" | "folds">,
  right: Pick<SavedWorkspace, "tabs" | "groups" | "parents" | "folds">,
): boolean {
  return left.tabs.length === right.tabs.length
    && left.tabs.every((tab, index) => tab === right.tabs[index])
    && (right.groups === undefined || sameWorkspaceGroups(left.groups ?? [], right.groups))
    && sameWorkspaceParents(left.parents, right.parents)
    && sameWorkspaceTabFolds(left.folds, right.folds);
}

function sameWorkspacePaneLayouts(
  left: readonly WorkspacePaneLayout[],
  right: readonly WorkspacePaneLayout[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function workspaceActivityUrl(workspaceId: string): string {
  return `${BASE_PATH}/api/workspaces/${encodeURIComponent(workspaceId)}/activity`;
}

function persistWorkspaceActivityOnPageHide(
  snapshot: WorkspaceActivitySnapshot,
  includeGroups: boolean,
): void {
  const body = JSON.stringify({
    tabs: snapshot.tabs,
    ...(includeGroups ? { groups: snapshot.groups } : {}),
    ...(snapshot.parents === undefined ? {} : { parents: snapshot.parents }),
    ...(snapshot.folds === undefined ? {} : { folds: snapshot.folds }),
    activeSession: snapshot.activeSession,
    sessionRevision: snapshot.sessionRevision,
    ...(supportsWorkspaceVersionChecks()
      ? { expectedUpdatedAt: snapshot.expectedUpdatedAt }
      : {}),
  });
  const url = workspaceActivityUrl(snapshot.workspaceId);
  if (typeof navigator.sendBeacon === "function") {
    try {
      if (navigator.sendBeacon(url, new Blob([body], { type: "application/json" }))) {
        return;
      }
    } catch {
      // Fall through to a keepalive request when beacon delivery is unavailable.
    }
  }
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => undefined);
}

function liveWorkspaceSession(
  savedWorkspace: SavedWorkspace,
  sessions: readonly Session[],
): string | null {
  const liveNames = new Set(sessions.map((session) => session.name));
  if (savedWorkspace.activeSession && liveNames.has(savedWorkspace.activeSession)) {
    return savedWorkspace.activeSession;
  }
  return savedWorkspace.tabs.find((sessionName) => liveNames.has(sessionName)) ?? null;
}

/**
 * A host restart leaves every tab dead, but the workspace itself is still open.
 * Prefer a live tab, then fall back to the saved active tab so the tab strip and
 * its recovery actions stay reachable with nothing running.
 */
function workspaceLandingSession(
  savedWorkspace: SavedWorkspace,
  sessions: readonly Session[],
): string | null {
  return liveWorkspaceSession(savedWorkspace, sessions)
    ?? savedWorkspace.activeSession
    ?? savedWorkspace.tabs[0]
    ?? null;
}

function hasSessionIdentity(session: Session, identity: SessionIdentity): boolean {
  return session.id === identity.id
    && session.created === identity.created
    && session.serverStarted === identity.serverStarted
    && session.serverPid === identity.serverPid;
}

function timerSessionIdentity(session: Session | undefined, sessionName: string): string {
  return session
    ? `${session.id}:${session.created}:${session.serverStarted}:${session.serverPid}`
    : sessionName;
}

function withoutTerminatedSessions(
  sessions: Session[],
  terminatedSessions: readonly SessionIdentity[],
): Session[] {
  if (terminatedSessions.length === 0) return sessions;
  return sessions.filter((session) => !terminatedSessions.some(
    (identity) => hasSessionIdentity(session, identity),
  ));
}

/**
 * listSessions() hangs the recovery list off the array as a non-enumerable
 * property, which any filtering copy drops. Return null for "this snapshot
 * carried no list" so a filtered array never clears known recovery records.
 */
function attachedRecoverableSessions(
  sessions: Session[],
  terminated: readonly SessionIdentity[] = [],
  previous: readonly RecoverableSession[] = [],
): RecoverableSession[] | null {
  const attached = (
    sessions as Session[] & { recoverableSessions?: RecoverableSession[] }
  ).recoverableSessions;
  if (!Array.isArray(attached)) return null;
  // An older inventory may still contain the identity just pre-archived here.
  // Keep its recovery controls until a snapshot observes the closure.
  const retained = previous.filter((record) => record.preArchived
    && !attached.some((item) => item.name === record.name)
    && sessions.some((session) => session.name === record.name
      && terminated.some((identity) => hasSessionIdentity(session, identity))));
  return retained.length ? [...attached, ...retained] : attached;
}

function isDashboardPath(path: string): boolean {
  return path === "/" || path === "";
}

function currentLocation(): MuxLocation {
  const path = window.location.pathname;
  const relative = BASE_PATH && path.startsWith(BASE_PATH)
    ? path.slice(BASE_PATH.length) || "/"
    : path;
  return { path: relative, search: workspaceSearchFromLocation(window.location) };
}

function targetUrl(path: string, search = currentLocation().search): string {
  return workspaceHref(`${BASE_PATH}${path === "/" ? "/" : path}`, search, window.location.hash);
}

function withoutRecentsEntry(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== "object") return {};
  const next = { ...(state as Record<string, unknown>) };
  delete next[RECENTS_ENTRY_KEY];
  return next;
}

function withoutNewSessionReturn(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== "object") return {};
  const next = { ...(state as Record<string, unknown>) };
  delete next[NEW_SESSION_RETURN_SESSION_KEY];
  return next;
}

function newSessionReturnSession(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const value = (state as Record<string, unknown>)[NEW_SESSION_RETURN_SESSION_KEY];
  return typeof value === "string" && value ? value : null;
}

function historyStateRecord(state: unknown): Record<string, unknown> {
  return state && typeof state === "object" && !Array.isArray(state)
    ? { ...(state as Record<string, unknown>) }
    : {};
}

function readSessionHistoryBindings(
  state: unknown,
  location: MuxLocation,
): SessionHistoryBindings | null {
  if (!state || typeof state !== "object") return null;
  const value = (state as Record<string, unknown>)[SESSION_BINDINGS_KEY];
  if (!value || typeof value !== "object") return null;
  const raw = value as { route?: unknown; tabs?: unknown };
  if (!Array.isArray(raw.tabs)) return null;

  const tabs = workspaceTabsFromSearch(location.search);
  if (raw.tabs.length !== tabs.length) return null;
  const parsedTabs: SessionHistoryBinding[] = [];
  for (let index = 0; index < raw.tabs.length; index += 1) {
    const item = raw.tabs[index];
    if (!item || typeof item !== "object") return null;
    const { name, sessionId } = item as { name?: unknown; sessionId?: unknown };
    if (
      typeof name !== "string"
      || name !== tabs[index]
      || (sessionId !== undefined && typeof sessionId !== "string")
    ) return null;
    parsedTabs.push({ name, ...(sessionId ? { sessionId } : {}) });
  }

  const route = parseSessionRoute(location.path);
  let parsedRoute: SessionHistoryBinding | undefined;
  if (raw.route !== undefined) {
    if (!raw.route || typeof raw.route !== "object" || !route) return null;
    const { name, sessionId } = raw.route as { name?: unknown; sessionId?: unknown };
    if (
      typeof name !== "string"
      || name !== route.sessionName
      || (sessionId !== undefined && typeof sessionId !== "string")
    ) return null;
    parsedRoute = { name, ...(sessionId ? { sessionId } : {}) };
  } else if (route) {
    return null;
  }

  return { route: parsedRoute, tabs: parsedTabs };
}

function resolveRenamedSession(
  sessionName: string,
  renames: SessionRenameAliases,
  knownSessions: readonly Session[],
  sessionId?: string,
): string {
  if (!sessionId) {
    const liveSession = knownSessions.find((session) => session.name === sessionName);
    if (liveSession) {
      return resolveRenamedSessionForId(sessionName, renames, liveSession.id);
    }
  }

  if (sessionId) return resolveRenamedSessionForId(sessionName, renames, sessionId);

  const candidates = renames.get(sessionName) || [];
  const resolved = new Set(candidates.map((alias) => (
    resolveRenamedSessionForId(sessionName, renames, alias.sessionId)
  )));
  return resolved.size === 1 ? [...resolved][0] : sessionName;
}

function removeRenameAlias(
  renames: SessionRenameAliases,
  sessionName: string,
  sessionId: string,
): void {
  const remaining = (renames.get(sessionName) || []).filter(
    (alias) => alias.sessionId !== sessionId,
  );
  if (remaining.length > 0) renames.set(sessionName, remaining);
  else renames.delete(sessionName);
}

function setRenameAlias(
  renames: SessionRenameAliases,
  sessionName: string,
  alias: SessionRenameAlias,
): void {
  const remaining = (renames.get(sessionName) || []).filter(
    (item) => item.sessionId !== alias.sessionId,
  );
  renames.set(sessionName, [...remaining, alias]);
}

function resolveRenamedSessionForId(
  sessionName: string,
  renames: SessionRenameAliases,
  sessionId: string,
): string {
  let resolved = sessionName;
  const seen = new Set<string>();
  while (!seen.has(resolved)) {
    seen.add(resolved);
    const alias = renames.get(resolved)?.find((item) => item.sessionId === sessionId);
    if (!alias) break;
    resolved = alias.nextName;
  }
  return resolved;
}

function reconcileRenamedSessions(
  sessions: Session[],
  renames: SessionRenameAliases,
): Session[] {
  let changed = false;
  const reconciled = sessions.map((session) => {
    const name = resolveRenamedSessionForId(session.name, renames, session.id);
    if (name === session.name) return session;
    changed = true;
    return { ...session, name };
  });
  return changed ? reconciled : sessions;
}

function recordSessionRename(
  renames: SessionRenameAliases,
  previousName: string,
  nextName: string,
  sessionId: string,
): void {
  const aliases = new Set<string>([previousName]);
  for (const alias of renames.keys()) {
    if (resolveRenamedSessionForId(alias, renames, sessionId) === previousName) {
      aliases.add(alias);
    }
  }
  removeRenameAlias(renames, nextName, sessionId);
  for (const alias of aliases) {
    if (alias === nextName) removeRenameAlias(renames, alias, sessionId);
    else setRenameAlias(renames, alias, { sessionId, nextName });
  }
}

function sessionIdForHistoryName(
  sessionName: string,
  sources: readonly SessionHistoryBindings[],
  knownSessions: readonly Session[],
  renames: SessionRenameAliases,
  overrides: readonly SessionHistoryBinding[],
): string | undefined {
  const override = overrides.find((binding) => (
    binding.name === sessionName && binding.sessionId
  ));
  if (override?.sessionId) return override.sessionId;

  const sourceBindings = sources.flatMap((source) => (
    source.route ? [source.route, ...source.tabs] : source.tabs
  ));
  const carried = sourceBindings.find((binding) => (
    binding.sessionId
    && resolveRenamedSessionForId(binding.name, renames, binding.sessionId) === sessionName
  ));
  if (carried?.sessionId) return carried.sessionId;

  const liveSession = knownSessions.find((session) => (
    session.name === sessionName
    && resolveRenamedSessionForId(session.name, renames, session.id) === sessionName
  ));
  if (liveSession) return liveSession.id;

  const aliasIds = new Set<string>();
  for (const [alias, candidates] of renames) {
    for (const candidate of candidates) {
      if (resolveRenamedSessionForId(alias, renames, candidate.sessionId) === sessionName) {
        aliasIds.add(candidate.sessionId);
      }
    }
  }
  return aliasIds.size === 1 ? [...aliasIds][0] : undefined;
}

function withSessionHistoryBindings(
  state: unknown,
  location: MuxLocation,
  knownSessions: readonly Session[],
  renames: SessionRenameAliases,
  sources: readonly SessionHistoryBindings[] = [],
  overrides: readonly SessionHistoryBinding[] = [],
): Record<string, unknown> {
  const next = historyStateRecord(state);
  const route = parseSessionRoute(location.path);
  const tabs = workspaceTabsFromSearch(location.search);
  if (!route && tabs.length === 0) {
    delete next[SESSION_BINDINGS_KEY];
    return next;
  }

  const bind = (name: string): SessionHistoryBinding => {
    const sessionId = sessionIdForHistoryName(
      name,
      sources,
      knownSessions,
      renames,
      overrides,
    );
    return { name, ...(sessionId ? { sessionId } : {}) };
  };
  const bindings: SessionHistoryBindings = {
    ...(route ? { route: bind(route.sessionName) } : {}),
    tabs: tabs.map(bind),
  };
  next[SESSION_BINDINGS_KEY] = bindings;
  return next;
}

function sessionHistoryBindingsMatch(left: unknown, right: unknown): boolean {
  const leftValue = left && typeof left === "object"
    ? (left as Record<string, unknown>)[SESSION_BINDINGS_KEY]
    : undefined;
  const rightValue = right && typeof right === "object"
    ? (right as Record<string, unknown>)[SESSION_BINDINGS_KEY]
    : undefined;
  return JSON.stringify(leftValue) === JSON.stringify(rightValue);
}

function canonicalizeRenamedLocation(
  location: MuxLocation,
  renames: SessionRenameAliases,
  knownSessions: readonly Session[],
  bindings?: SessionHistoryBindings | null,
  routeSessionId?: string,
): MuxLocation {
  if (renames.size === 0) return location;
  const route = parseSessionRoute(location.path);
  const path = route
    ? sessionPath(
      resolveRenamedSession(
        route.sessionName,
        renames,
        knownSessions,
        routeSessionId ?? bindings?.route?.sessionId,
      ),
      route.recentsOpen,
    )
    : location.path;
  const sourceTabs = workspaceTabsFromSearch(location.search);
  const sourceGroups = workspaceGroupsFromSearch(location.search, sourceTabs);
  const renamedNames = new Map(sourceTabs.map((sessionName, index) => [
    sessionName,
    resolveRenamedSession(sessionName, renames, knownSessions, bindings?.tabs[index]?.sessionId),
  ]));
  // Remove stale destination entries before renaming. Their children keep the
  // nearest surviving ancestor instead of joining the replacement session.
  const staleTargets = new Set([...renamedNames].flatMap(([source, target]) => (
    source !== target && renamedNames.get(target) === target ? [target] : []
  )));
  const retainedTabs = sourceTabs.filter((name) => !staleTargets.has(name));
  const tabs = retainedTabs.map((name) => renamedNames.get(name) ?? name);
  const groups = sourceGroups.map((group) => ({
    ...group,
    tabs: group.tabs.filter((name) => !staleTargets.has(name))
      .map((name) => renamedNames.get(name) ?? name),
  }));
  const retainedParents = normalizeWorkspaceParents(
    workspaceParentsFromSearch(location.search, sourceTabs), retainedTabs,
  );
  const parents = normalizeWorkspaceParents(Object.fromEntries(
    Object.entries(retainedParents).map(
      ([child, parent]) => [renamedNames.get(child) ?? child, renamedNames.get(parent) ?? parent],
    ),
  ), tabs);
  const folds = workspaceFoldsFromSearch(location.search, sourceTabs).map((fold) => ({
    ...fold,
    tabs: fold.tabs.filter((name) => !staleTargets.has(name)).map((name) => renamedNames.get(name) ?? name),
  }));
  const search = searchWithWorkspaceState(location.search, tabs, groups, parents, folds);
  return path === location.path && search === location.search
    ? location
    : { path, search };
}

function RoutedNewSessionScreen({
  onCreated,
  onCancel,
  onActiveChange,
  sessionNavigation,
  workspaceLoading,
  desktopTabOrientation,
}: RoutedNewSessionScreenProps) {
  const viewToken = useRef(Symbol("muxdeck-new-session-view")).current;

  useLayoutEffect(() => {
    onActiveChange(viewToken, true);
    return () => onActiveChange(viewToken, false);
  }, [onActiveChange, viewToken]);

  return (
    <NewSessionScreen
      onCreated={(name, sessionId) => onCreated(name, sessionId, viewToken)}
      onCancel={onCancel}
      sessionNavigation={sessionNavigation}
      workspaceLoading={workspaceLoading}
      desktopTabOrientation={desktopTabOrientation}
    />
  );
}

function AppRoutes() {
  const { bindings: shortcutBindings } = useShortcutSettings();
  const { theme } = useTheme();
  const [location, setLocation] = useState(currentLocation);
  const [consoleBars, setConsoleBars] = useState(storedConsoleBars);
  const [desktopTabOrientation, setDesktopTabOrientationState] =
    useState<WorkspaceTabOrientation>(storedDesktopTabOrientation);
  const [desktopTabRailWidth, setDesktopTabRailWidthState] =
    useState(storedDesktopTabRailWidth);
  const [desktopTabActionsVisible, setDesktopTabActionsVisibleState] =
    useState(storedDesktopTabActionsVisible);
  const [selectedWorkspaceTabs, setSelectedWorkspaceTabs] = useState<string[]>([]);
  const [bulkSessionAction, setBulkSessionAction] = useState<{
    action: BulkSessionAction; targets: BulkSessionTarget[]; workspaceKey: string;
  } | null>(null);
  const [bulkWorkspaceTransfer, setBulkWorkspaceTransfer] = useState<{
    sessionNames: string[];
    workspaceKey: string;
    sourceWorkspaceId: string | null;
    sourceWorkspaceName: string | null;
  } | null>(null);
  const [mobileConsoleMode, setMobileConsoleMode] = useState<MobileConsoleMode>(
    "terminal",
  );
  const [historyPanelWidth, setHistoryPanelWidth] = useState(
    DEFAULT_HISTORY_PANEL_WIDTH,
  );
  const [workspace, setWorkspace] = useState<SessionWorkspaceState>(() => {
    const initialLocation = currentLocation();
    const route = parseSessionRoute(initialLocation.path);
    const tabs = workspaceTabsFromSearch(initialLocation.search, route?.sessionName);
    return restoreWorkspaceTabs(
      createSessionWorkspace(),
      route?.sessionName,
      tabs,
      workspaceGroupsFromSearch(initialLocation.search, tabs),
      workspaceParentsFromSearch(initialLocation.search, tabs), workspaceFoldsFromSearch(initialLocation.search, tabs),
    );
  });
  const [workspacePaneLayouts, setWorkspacePaneLayouts] = useState<WorkspacePaneLayout[]>([]);
  const [activeWorkspacePane, setActiveWorkspacePane] = useState<{ layoutId: string; paneId: string } | null>(null);
  const workspacePaneLayoutsRef = useRef<WorkspacePaneLayout[]>([]);
  const [workspacePaneLayoutsBusy, setWorkspacePaneLayoutsBusy] = useState(false);
  const [hydratedWorkspaceId, setHydratedWorkspaceId] = useState<string | null>(null);
  const [newlySavedWorkspaceId, setNewlySavedWorkspaceId] = useState<string | null>(null);
  const [temporaryTerminalKey, setTemporaryTerminalKey] = useState(newTemporaryTerminalKey);
  const [workspaceCallbackSessions, setWorkspaceCallbackSessions] = useState<string[]>(() => (
    readTemporaryCallbackSessions(temporaryTerminalKey)
  ));
  const [workspaceCallbackBusy, setWorkspaceCallbackBusy] = useState(false);
  const [globalCallbackSnapshot, setGlobalCallbackSnapshot] = useState<GlobalCallbackSnapshot>({
    callbackSessions: [],
    globalCallbackSessions: [],
    workspaceCallbacks: [],
    sessionRevision: 0,
  });
  const [globalCallbackBusy, setGlobalCallbackBusy] = useState(false);
  const [callbacksLoaded, setCallbacksLoaded] = useState(false);
  const workspaceCallbackSessionsRef = useRef<string[]>(workspaceCallbackSessions);
  workspaceCallbackSessionsRef.current = workspaceCallbackSessions;
  const globalCallbackSnapshotRef = useRef<GlobalCallbackSnapshot>(globalCallbackSnapshot);
  globalCallbackSnapshotRef.current = globalCallbackSnapshot;
  const temporaryTerminalUsed = useRef(false);
  const temporaryTerminalKeyRef = useRef(temporaryTerminalKey);
  temporaryTerminalKeyRef.current = temporaryTerminalKey;
  const onTemporaryTerminalUsed = useCallback(() => {
    if (!savedWorkspaceIdFromSearch(currentLocation().search)) temporaryTerminalUsed.current = true;
  }, []);
  const releaseTemporaryTerminal = useCallback((destination?: string) => {
    if (!temporaryTerminalUsed.current) return;
    temporaryTerminalUsed.current = false;
    try { sessionStorage.removeItem(`${FLOATING_TERMINAL_STORAGE_PREFIX}${temporaryTerminalKeyRef.current}`); } catch { /* Storage can be unavailable. */ }
    void releaseUtilityTerminal(temporaryTerminalKeyRef.current, destination)
      .catch((error: unknown) => console.error(error));
  }, []);
  useEffect(() => {
    const workspaceId = savedWorkspaceIdFromSearch(location.search);
    const inWorkspace = Boolean(
      parseSessionRoute(location.path)
      || parseNewSessionRoute(location.path)
      || parsePaneLayoutRoute(location.path),
    );
    if (temporaryTerminalUsed.current && (workspaceId || !inWorkspace)) {
      releaseTemporaryTerminal(workspaceId && workspaceId === newlySavedWorkspaceId ? `workspace:${workspaceId}` : undefined);
      setTemporaryTerminalKey(newTemporaryTerminalKey());
    }
  }, [location.path, location.search, newlySavedWorkspaceId, releaseTemporaryTerminal]);
  useEffect(() => {
    const release = () => releaseTemporaryTerminal();
    window.addEventListener("pagehide", release);
    return () => { window.removeEventListener("pagehide", release); release(); };
  }, [releaseTemporaryTerminal]);
  const [activeWorkspaceIdentity, setActiveWorkspaceIdentity] =
    useState<ActiveWorkspaceIdentity | null>(null);
  const workspaceSeparators = useWorkspaceSeparators(
    savedWorkspaceIdFromSearch(location.search), workspace.openSessions, activeWorkspaceIdentity,
  );
  const [workspaceSyncProblem, setWorkspaceSyncProblem] = useState<WorkspaceSyncProblem | null>(
    null,
  );
  const [workspaceGroupsSupported, setWorkspaceGroupsSupported] = useState<boolean | null>(null);
  const [workspaceGroupsPending, setWorkspaceGroupsPending] = useState(false);
  const [dismissedWorkspaceSyncProblem, setDismissedWorkspaceSyncProblem] =
    useState<WorkspaceSyncProblem | null>(null);
  const [knownSessions, setKnownSessions] = useState<Session[]>([]);
  const [sessionInventoryLoaded, setSessionInventoryLoaded] = useState(false);
  const { uncheckedReadySessions, checkSessionReady, markSessionUnread } = useSessionReadyAttention(knownSessions);
  const [recoverableSessions, setRecoverableSessions] = useState<RecoverableSession[]>([]);
  const [pendingForgets, setPendingForgets] = useState<PendingForget[]>([]);
  const pendingForgetsRef = useRef<PendingForget[]>([]);
  const [recoveryRefreshKey, setRecoveryRefreshKey] = useState(0);
  const [recreatingSession, setRecreatingSession] = useState<string | null>(null);
  const [recreateDialogOpen, setRecreateDialogOpen] = useState(false);
  const [historySaveError, setHistorySaveError] = useState<string | null>(null);
  const [quickSessionBusy, setQuickSessionBusy] = useState(false);
  const [quickSessionError, setQuickSessionError] = useState<string | null>(null);
  const [renameWarnings, setRenameWarnings] = useState<Map<string, SessionRenameWarning>>(
    () => new Map(),
  );
  const pendingRecentsNavigation = useRef<PendingRecentsNavigation | null>(null);
  const pendingWorkspaceSnapshot = useRef<PendingWorkspaceSnapshot | null>(null);
  const activeNewSessionView = useRef<NewSessionViewToken | null>(null);
  const sessionRenames = useRef<SessionRenameAliases>(new Map());
  const knownSessionsRef = useRef<Session[]>([]);
  const recoverableSessionsRef = useRef<RecoverableSession[]>([]);
  const terminatedSessionsRef = useRef<SessionIdentity[]>([]);
  const locationRef = useRef(location);
  const workspaceRef = useRef(workspace);
  const hydratedWorkspaceIdRef = useRef<string | null>(null);
  const activeWorkspaceIdentityRef = useRef<ActiveWorkspaceIdentity | null>(null);
  const workspaceHydrationRequest = useRef(0);
  const workspaceHydrationInFlight = useRef<string | null>(null);
  const workspaceSessionRevision = useRef<{
    workspaceId: string;
    value: number;
  } | null>(null);
  const workspaceGroupsSupportedRef = useRef<boolean | null>(null);
  const workspaceGroupsProbeInFlight = useRef<symbol | null>(null);
  const workspaceActivityTimer = useRef<number | null>(null);
  const stagedWorkspaceActivity = useRef<WorkspaceActivitySnapshot | null>(null);
  const queuedWorkspaceActivities = useRef<WorkspaceActivitySnapshot[]>([]);
  const failedWorkspaceActivity = useRef<WorkspaceActivitySnapshot | null>(null);
  const lastSavedWorkspaceActivity = useRef<WorkspaceActivitySnapshot | null>(null);
  const workspaceActivityRunning = useRef(false);
  const workspaceActivityInFlight = useRef<WorkspaceActivitySnapshot | null>(null);
  const workspaceActivityCompletion = useRef<Promise<void> | null>(null);
  const canonicalWorkspace = useRef<SavedWorkspace | null>(null);
  const acknowledgedWorkspaceActivities = useRef(new WeakSet<WorkspaceActivitySnapshot>());
  const receiveWorkspaceSnapshot = useRef<(
    snapshot: SavedWorkspace,
    acknowledged?: WorkspaceActivitySnapshot,
    force?: boolean,
  ) => void>(() => undefined);
  const workspaceActivityFlush = useRef<() => void>(() => undefined);
  const workspaceActivityCommit = useRef<() => void>(() => undefined);
  const workspaceActivitySuppressedFor = useRef<string | null>(null);
  const navigationGeneration = useRef(0);
  const focusDashboardAfterSessionClose = useRef(false);
  const focusWorkspaceTabAfterNavigation = useRef<string | null>(null);
  const appMounted = useRef(true);
  const quickSessionCreating = useRef(false);

  const setDesktopTabOrientation = useCallback((orientation: WorkspaceTabOrientation) => {
    setDesktopTabOrientationState(orientation);
    try {
      writeViewPreference(DESKTOP_TAB_ORIENTATION_KEY, orientation);
    } catch {
      // Keep the in-memory choice when storage is unavailable.
    }
  }, []);

  const setDesktopTabRailWidth = useCallback((width: number) => {
    const clampedWidth = clampDesktopTabRailWidth(width);
    setDesktopTabRailWidthState(clampedWidth);
    try {
      writeViewPreference(DESKTOP_TAB_RAIL_WIDTH_KEY, String(clampedWidth));
    } catch {
      // Keep the in-memory choice when storage is unavailable.
    }
  }, []);

  const setDesktopTabActionsVisible = useCallback((visible: boolean) => {
    setDesktopTabActionsVisibleState(visible);
    try {
      writeViewPreference(DESKTOP_TAB_ACTIONS_VISIBLE_KEY, String(visible));
    } catch {
      // Keep the in-memory choice when storage is unavailable.
    }
  }, []);

  locationRef.current = location;
  workspaceRef.current = workspace;
  recoverableSessionsRef.current = recoverableSessions;
  workspacePaneLayoutsRef.current = workspacePaneLayouts;

  useEffect(() => {
    const reconciled = reconcileWorkspacePaneLayouts(
      workspacePaneLayoutsRef.current,
      workspace.openSessions,
    );
    if (sameWorkspacePaneLayouts(reconciled, workspacePaneLayoutsRef.current)) return;
    workspacePaneLayoutsRef.current = reconciled;
    setWorkspacePaneLayouts(reconciled);
  }, [workspace.openSessions]);

  const recordWorkspaceGroupsSupport = useCallback((supported: boolean | null) => {
    workspaceGroupsSupportedRef.current = supported;
    setWorkspaceGroupsSupported(supported);
    if (supported === null) {
      workspaceGroupsProbeInFlight.current = null;
      setWorkspaceGroupsPending(false);
    }
  }, []);

  useLayoutEffect(() => {
    if (!focusDashboardAfterSessionClose.current || !isDashboardPath(location.path)) return;
    focusDashboardAfterSessionClose.current = false;
    document.querySelector<HTMLInputElement>(".search-field input")?.focus();
  }, [location.path]);

  useLayoutEffect(() => {
    const sessionName = focusWorkspaceTabAfterNavigation.current;
    const route = parseSessionRoute(location.path);
    if (!sessionName || route?.sessionName !== sessionName || route.recentsOpen) return;
    const target = Array.from(document.querySelectorAll<HTMLButtonElement>(
      "#muxdeck-session-tabs [role='tab']",
    )).find((tab) => (
      tab.closest<HTMLElement>(".workspace-tab")?.dataset.workspaceSessionName === sessionName
    ));
    if (!target) return;
    focusWorkspaceTabAfterNavigation.current = null;
    target.focus();
  }, [location.path]);

  const setHydratedWorkspaceBinding = useCallback((workspaceId: string | null) => {
    hydratedWorkspaceIdRef.current = workspaceId;
    setHydratedWorkspaceId(workspaceId);
  }, []);

  const setWorkspaceIdentity = useCallback((workspace: ActiveWorkspaceIdentity | null) => {
    activeWorkspaceIdentityRef.current = workspace;
    setActiveWorkspaceIdentity(workspace);
  }, []);

  const applyGlobalCallbackSnapshot = useCallback((snapshot: GlobalCallbackSnapshot) => {
    // HTTP responses and both streams can arrive out of order. Agent messages
    // have their own revision and must not be rejected by the session fence.
    const merged = mergeCallbackSnapshot(globalCallbackSnapshotRef.current, snapshot);
    globalCallbackSnapshotRef.current = merged;
    setGlobalCallbackSnapshot(merged);
    setCallbacksLoaded(true);

    // A callback event also carries the saved workspace queues. Keep the local
    // workspace scope aligned when another browser tab changes this workspace.
    const workspaceId = savedWorkspaceIdFromSearch(currentLocation().search);
    if (!workspaceId || hydratedWorkspaceIdRef.current !== workspaceId) return;
    const currentRevision = workspaceSessionRevision.current;
    if (
      currentRevision?.workspaceId === workspaceId
      && merged.sessionRevision < currentRevision.value
    ) return;
    const source = merged.workspaceCallbacks.find((item) => item.workspaceId === workspaceId);
    const nextSessions = normalizeCallbackSessions(source?.sessions);
    const currentSessions = workspaceCallbackSessionsRef.current;
    if (
      currentSessions.length !== nextSessions.length
      || currentSessions.some((session, index) => session !== nextSessions[index])
    ) {
      workspaceCallbackSessionsRef.current = nextSessions;
      setWorkspaceCallbackSessions(nextSessions);
      const identity = activeWorkspaceIdentityRef.current;
      if (identity?.id === workspaceId) {
        setWorkspaceIdentity({ ...identity, callbackSessions: nextSessions });
      }
    }
    if (workspaceSessionRevision.current?.workspaceId === workspaceId) {
      workspaceSessionRevision.current = {
        workspaceId,
        value: merged.sessionRevision,
      };
    }
  }, [setWorkspaceIdentity]);

  const refreshGlobalCallbackSnapshot = useCallback(async () => {
    try {
      const snapshot = await getGlobalCallbackSessions();
      if (!appMounted.current) return;
      applyGlobalCallbackSnapshot(snapshot);
    } catch (error) {
      // Keep the last known snapshot when the optional global endpoint is
      // unavailable (for example during a rolling deployment).
      console.warn("Unable to refresh global callback list", error);
    }
  }, [applyGlobalCallbackSnapshot]);

  useEffect(() => {
    appMounted.current = true;
    return () => {
      appMounted.current = false;
      workspaceHydrationRequest.current += 1;
      workspaceHydrationInFlight.current = null;
      if (workspaceActivityTimer.current !== null) {
        window.clearTimeout(workspaceActivityTimer.current);
        workspaceActivityTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    void refreshGlobalCallbackSnapshot();
  }, [refreshGlobalCallbackSnapshot]);

  useEffect(() => {
    // Saved workspaces carry callbacks on their own stream. Sharing this
    // connection leaves room for API writes on HTTP/1.1 with several tabs.
    if (hydratedWorkspaceId
      && hydratedWorkspaceId === savedWorkspaceIdFromSearch(location.search)
    ) return;
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = subscribeToCallbackSessions({
        onSnapshot: (snapshot) => {
          if (!appMounted.current) return;
          applyGlobalCallbackSnapshot(snapshot);
        },
        onError: (error) => {
          // EventSource reconnects automatically; keep the last good snapshot
          // visible while a transient connection is being retried.
          console.warn("Callback stream connection lost", error);
        },
      });
    } catch (error) {
      // Older deployments or browsers without EventSource retain the existing
      // fetch-on-open behavior as a safe fallback.
      console.warn("Unable to subscribe to the callback stream", error);
    }
    return () => unsubscribe();
  }, [applyGlobalCallbackSnapshot, hydratedWorkspaceId, location.search]);

  const stateForLocation = useCallback((
    state: unknown,
    path: string,
    search: string,
    overrides: readonly SessionHistoryBinding[] = [],
  ) => {
    const sourceBindings = readSessionHistoryBindings(
      window.history.state,
      currentLocation(),
    );
    return withSessionHistoryBindings(
      state,
      { path, search },
      knownSessionsRef.current,
      sessionRenames.current,
      sourceBindings ? [sourceBindings] : [],
      overrides,
    );
  }, []);

  const replaceLocation = useCallback((
    state: unknown,
    path: string,
    search: string,
    overrides: readonly SessionHistoryBinding[] = [],
  ) => {
    navigationGeneration.current += 1;
    window.history.replaceState(
      stateForLocation(state, path, search, overrides),
      "",
      targetUrl(path, search),
    );
  }, [stateForLocation]);

  const pushLocation = useCallback((
    state: unknown,
    path: string,
    search: string,
    overrides: readonly SessionHistoryBinding[] = [],
  ) => {
    navigationGeneration.current += 1;
    window.history.pushState(
      stateForLocation(state, path, search, overrides),
      "",
      targetUrl(path, search),
    );
  }, [stateForLocation]);

  const detachSavedWorkspace = useCallback((message?: string) => {
    const detachedWorkspaceId = hydratedWorkspaceIdRef.current;
    workspaceHydrationRequest.current += 1;
    workspaceHydrationInFlight.current = null;
    workspaceSessionRevision.current = null;
    recordWorkspaceGroupsSupport(null);
    setHydratedWorkspaceBinding(null);
    setWorkspaceIdentity(null);
    if (stagedWorkspaceActivity.current?.workspaceId === detachedWorkspaceId) {
      stagedWorkspaceActivity.current = null;
    }
    queuedWorkspaceActivities.current = queuedWorkspaceActivities.current.filter(
      (activity) => activity.workspaceId !== detachedWorkspaceId,
    );
    failedWorkspaceActivity.current = null;
    lastSavedWorkspaceActivity.current = null;
    if (workspaceActivityTimer.current !== null) {
      window.clearTimeout(workspaceActivityTimer.current);
      workspaceActivityTimer.current = null;
    }

    const current = currentLocation();
    const detachedPath = isBareSessionIndexRoute(current.path)
      ? (workspaceRef.current.openSessions[0]
        ? sessionPath(workspaceRef.current.openSessions[0])
        : "/")
      : isKnownAppRoute(current.path)
        ? current.path
        : "/";
    const search = searchWithSavedWorkspaceId(
      searchWithWorkspaceState(
        current.search,
        workspaceRef.current.openSessions,
        workspaceRef.current.groups,
        workspaceRef.current.parents ?? {}, workspaceRef.current.folds ?? [],
      ),
      null,
    );
    replaceLocation(window.history.state, detachedPath, search);
    setLocation({ path: detachedPath, search });
    setWorkspaceSyncProblem(message ? { kind: "detached", message } : null);
  }, [
    recordWorkspaceGroupsSupport,
    replaceLocation,
    setHydratedWorkspaceBinding,
    setWorkspaceIdentity,
  ]);

  const hydrateSavedWorkspace = useCallback(async (
    workspaceId: string,
    resume = false,
    revisionFence?: number,
  ) => {
    workspaceActivityCommit.current();
    const requestId = ++workspaceHydrationRequest.current;
    workspaceHydrationInFlight.current = workspaceId;
    workspaceSessionRevision.current = revisionFence === undefined
      ? null
      : { workspaceId, value: revisionFence };
    recordWorkspaceGroupsSupport(null);
    setHydratedWorkspaceBinding(null);
    setWorkspaceCallbackSessions([]);
    if (activeWorkspaceIdentityRef.current?.id !== workspaceId) {
      setWorkspaceIdentity(null);
    }
    failedWorkspaceActivity.current = null;
    setWorkspaceSyncProblem(null);

    try {
      let receivedSessionInventory = false;
      const [savedWorkspace, sessions] = await Promise.all([
        getWorkspace(workspaceId),
        listSessions().then((sessions) => { receivedSessionInventory = true; return sessions; })
          .catch(() => knownSessionsRef.current),
      ]);
      if (
        !appMounted.current
        || requestId !== workspaceHydrationRequest.current
        || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
      ) return;

      const currentSessions = withoutTerminatedSessions(
        sessions,
        terminatedSessionsRef.current,
      );
      const hydratedRecoverable = attachedRecoverableSessions(sessions, terminatedSessionsRef.current, recoverableSessionsRef.current);
      // A session link (`/session/<name>?workspace=<id>`) names the tab to show.
      // The saved active session is only the last selection of some page, so it
      // must not replace a route tab that is live, fork-synced, or pre-archived.
      const loadedRoute = resume ? null : parseSessionRoute(currentLocation().path);
      const routeSession = loadedRoute
        && savedWorkspace.tabs.includes(loadedRoute.sessionName)
        && (
          currentSessions.some((session) => session.name === loadedRoute.sessionName)
          || forkSyncGroupFromSearch(currentLocation().search)
          || hydratedRecoverable?.some((record) => (
            record.name === loadedRoute.sessionName && record.preArchived
          ))
        )
        ? loadedRoute.sessionName
        : null;
      const targetSession = routeSession ?? liveWorkspaceSession(savedWorkspace, currentSessions);
      const landingSession = routeSession ?? workspaceLandingSession(savedWorkspace, currentSessions);
      const restoredWorkspace = restoreWorkspaceTabs(
        createSessionWorkspace(),
        routeSession ?? savedWorkspace.activeSession ?? targetSession ?? undefined,
        savedWorkspace.tabs,
        savedWorkspace.groups ?? [],
        savedWorkspace.parents ?? {}, savedWorkspace.folds ?? [],
      );
      workspaceRef.current = restoredWorkspace;
      setWorkspace(restoredWorkspace);
      setWorkspaceCallbackSessions(normalizeCallbackSessions(savedWorkspace.callbackSessions));
      const restoredPaneLayouts = reconcileWorkspacePaneLayouts(
        savedWorkspace.paneLayouts ?? [],
        savedWorkspace.tabs,
      );
      workspacePaneLayoutsRef.current = restoredPaneLayouts;
      setWorkspacePaneLayouts(restoredPaneLayouts);
      knownSessionsRef.current = currentSessions;
      setKnownSessions(currentSessions);
      if (receivedSessionInventory) setSessionInventoryLoaded(true);
      if (hydratedRecoverable) setRecoverableSessions(hydratedRecoverable);
      failedWorkspaceActivity.current = null;
      lastSavedWorkspaceActivity.current = null;
      recordWorkspaceGroupsSupport(Array.isArray(savedWorkspace.groups));
      workspaceSessionRevision.current = {
        workspaceId,
        value: savedWorkspace.sessionRevision,
      };
      canonicalWorkspace.current = savedWorkspace;
      setWorkspaceIdentity(savedWorkspace);
      setHydratedWorkspaceBinding(workspaceId);
      workspaceHydrationInFlight.current = null;

      const current = currentLocation();
      const route = parseSessionRoute(current.path);
      const paneRoute = parsePaneLayoutRoute(current.path);
      let path = current.path;
      if (route || isBareSessionIndexRoute(current.path) || (resume && isDashboardPath(current.path))) {
        path = route && route.sessionName === routeSession
          ? sessionPath(route.sessionName, route.recentsOpen)
          : landingSession
          ? sessionPath(landingSession, Boolean(route?.recentsOpen))
          : "/";
      } else if (
        paneRoute
        && !restoredPaneLayouts.some((layout) => layout.id === paneRoute.layoutId)
      ) {
        path = landingSession ? sessionPath(landingSession) : "/";
      } else if (!isKnownAppRoute(current.path)) {
        path = resume && landingSession ? sessionPath(landingSession) : "/";
      }
      const search = searchWithSavedWorkspaceId(
        searchWithWorkspaceState(
          current.search,
          savedWorkspace.tabs,
          savedWorkspace.groups ?? [],
          savedWorkspace.parents ?? {}, savedWorkspace.folds ?? [],
        ),
        workspaceId,
      );
      const liveTarget = targetSession
        ? currentSessions.find((session) => session.name === targetSession)
        : undefined;
      replaceLocation(
        window.history.state,
        path,
        search,
        liveTarget ? [{ name: liveTarget.name, sessionId: liveTarget.id }] : [],
      );
      setLocation({ path, search });
    } catch (error) {
      if (
        !appMounted.current
        || requestId !== workspaceHydrationRequest.current
        || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
      ) return;
      workspaceHydrationInFlight.current = null;
      if (error instanceof ApiRequestError && error.status === 404) {
        detachSavedWorkspace(
          "That saved workspace no longer exists. Its current tabs are still open as an unsaved workspace.",
        );
        return;
      }
      setHydratedWorkspaceBinding(null);
      setWorkspaceIdentity(null);
      setWorkspaceSyncProblem({
        kind: "load",
        message: workspaceErrorMessage(error, "Unable to load the saved workspace"),
      });
    }
  }, [
    detachSavedWorkspace,
    recordWorkspaceGroupsSupport,
    replaceLocation,
    setHydratedWorkspaceBinding,
    setWorkspaceIdentity,
  ]);

  const openSavedWorkspace = useCallback((savedWorkspace: SavedWorkspace) => {
    setWorkspaceIdentity(savedWorkspace);
    const current = currentLocation();
    const search = searchWithSavedWorkspaceId(current.search, savedWorkspace.id);
    replaceLocation(window.history.state, current.path, search);
    setLocation({ path: current.path, search });
    void hydrateSavedWorkspace(savedWorkspace.id, true);
  }, [hydrateSavedWorkspace, replaceLocation, setWorkspaceIdentity]);

  const saveCurrentWorkspace = useCallback(async (name: string) => {
    const startingLocation = currentLocation();
    if (
      savedWorkspaceIdFromSearch(startingLocation.search)
      || hydratedWorkspaceIdRef.current
    ) {
      throw new Error("This workspace is already saved and syncing automatically.");
    }

    const currentWorkspace = workspaceRef.current;
    const tabs = [...currentWorkspace.openSessions];
    const groups = currentWorkspace.groups.map((group) => ({
      ...group,
      tabs: [...group.tabs],
    }));
    const route = parseSessionRoute(startingLocation.path);
    const paneRoute = parsePaneLayoutRoute(startingLocation.path);
    const paneLayout = paneRoute
      ? workspacePaneLayoutsRef.current.find((layout) => layout.id === paneRoute.layoutId)
      : undefined;
    const paneSession = paneLayout
      ? workspacePaneSessions(
          reconcileWorkspacePaneLayouts([paneLayout], tabs)[0],
        )[0] ?? null
      : null;
    const activeSession = route && tabs.includes(route.sessionName)
      ? route.sessionName
      : paneSession && tabs.includes(paneSession)
        ? paneSession
        : null;
    const startingNavigationGeneration = navigationGeneration.current;
    const created = await createWorkspace({
      name, tabs, groups, activeSession,
      ...(currentWorkspace.parents ? { parents: currentWorkspace.parents } : {}),
      ...(currentWorkspace.folds?.length ? { folds: currentWorkspace.folds } : {}),
      ...(workspaceSeparators.anchors.length ? { separators: workspaceSeparators.anchors } : {}),
      ...(workspaceSeparators.beforeAnchors.length ? { separatorsBefore: workspaceSeparators.beforeAnchors } : {}),
      ...(workspacePaneLayoutsRef.current.length
        ? { paneLayouts: workspacePaneLayoutsRef.current }
        : {}),
      ...(workspaceCallbackSessionsRef.current.length
        ? { callbackSessions: [...workspaceCallbackSessionsRef.current] }
        : {}),
    });
    if (!appMounted.current) return;

    const latestLocation = currentLocation();
    if (navigationGeneration.current !== startingNavigationGeneration) {
      const message = (
        "The workspace was saved on the server, but this page changed before it could be "
        + "opened. Find it in Sessions; this page was not changed."
      );
      setWorkspaceSyncProblem({ kind: "create", message });
      throw new Error(message);
    }
    if (
      savedWorkspaceIdFromSearch(latestLocation.search)
      || hydratedWorkspaceIdRef.current
    ) {
      throw new Error(
        "The workspace was saved, but this page switched workspaces before it could be opened. Find it in Sessions.",
      );
    }

    workspaceHydrationRequest.current += 1;
    workspaceHydrationInFlight.current = null;
    failedWorkspaceActivity.current = null;
    stagedWorkspaceActivity.current = null;
    if (workspaceActivityTimer.current !== null) {
      window.clearTimeout(workspaceActivityTimer.current);
      workspaceActivityTimer.current = null;
    }

    const createdGroupsSupported = Array.isArray(created.groups);
    const serverGroups = created.groups ?? [];
    const groupsPersisted = createdGroupsSupported
      && sameWorkspaceGroups(serverGroups, groups);
    const boundGroups = groupsPersisted ? serverGroups : groups;
    const boundWorkspace = restoreWorkspaceTabs(
      workspaceRef.current,
      created.activeSession ?? undefined,
      created.tabs,
      boundGroups,
      created.parents ?? currentWorkspace.parents ?? {}, created.folds ?? currentWorkspace.folds ?? [],
    );
    workspaceRef.current = boundWorkspace;
    setWorkspace(boundWorkspace);
    setWorkspaceCallbackSessions(normalizeCallbackSessions(created.callbackSessions));
    const createdPaneLayouts = reconcileWorkspacePaneLayouts(
      created.paneLayouts ?? workspacePaneLayoutsRef.current,
      created.tabs,
    );
    workspacePaneLayoutsRef.current = createdPaneLayouts;
    setWorkspacePaneLayouts(createdPaneLayouts);
    workspaceSessionRevision.current = {
      workspaceId: created.id,
      value: created.sessionRevision,
    };
    canonicalWorkspace.current = created;
    recordWorkspaceGroupsSupport(createdGroupsSupported);
    setWorkspaceGroupsPending(!groupsPersisted && boundGroups.length > 0);
    lastSavedWorkspaceActivity.current = {
      workspaceId: created.id,
      tabs: [...created.tabs],
      groups: (createdGroupsSupported ? serverGroups : boundGroups).map((group) => ({
        ...group,
        tabs: [...group.tabs],
      })),
      parents: created.parents,
      folds: created.folds,
      activeSession: created.activeSession,
      sessionRevision: created.sessionRevision,
    };
    setWorkspaceIdentity(created);
    void refreshGlobalCallbackSnapshot();
    setNewlySavedWorkspaceId(created.id);
    setHydratedWorkspaceBinding(created.id);
    setWorkspaceSyncProblem(null);

    const search = searchWithSavedWorkspaceId(
      searchWithWorkspaceState(
        latestLocation.search,
        created.tabs,
        boundGroups,
        created.parents ?? currentWorkspace.parents ?? {}, created.folds ?? currentWorkspace.folds ?? [],
      ),
      created.id,
    );
    replaceLocation(window.history.state, latestLocation.path, search);
    setLocation({ path: latestLocation.path, search });
  }, [
    recordWorkspaceGroupsSupport,
    replaceLocation,
    setHydratedWorkspaceBinding,
    setWorkspaceIdentity,
    refreshGlobalCallbackSnapshot,
    workspaceSeparators.anchors,
    workspaceSeparators.beforeAnchors,
  ]);

  const renameCurrentWorkspace = useCallback(async (name: string) => {
    const startingLocation = currentLocation();
    const workspaceId = savedWorkspaceIdFromSearch(startingLocation.search);
    if (!workspaceId || hydratedWorkspaceIdRef.current !== workspaceId) {
      throw new Error("This saved workspace is not ready to rename yet.");
    }

    const updated = await updateWorkspace(workspaceId, { name: name.trim() });
    if (
      !appMounted.current
      || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
      || hydratedWorkspaceIdRef.current !== workspaceId
    ) return;
    if (canonicalWorkspace.current?.id === workspaceId
      && canonicalWorkspace.current.updatedAt > updated.updatedAt
    ) return;
    receiveWorkspaceSnapshot.current(updated);
    setWorkspaceIdentity(updated);
  }, [setWorkspaceIdentity]);

  const updateCallbackSessionHold = useCallback(async (name: string, onHold: boolean) => {
    const updated = await setCallbackSessionHold(name, onHold);
    if (appMounted.current) applyGlobalCallbackSnapshot(updated);
  }, [applyGlobalCallbackSnapshot]);

  const updateWorkspaceCallbackSessions = useCallback(async (
    nextSessions: readonly string[],
  ) => {
    const normalized = normalizeCallbackSessions(nextSessions);
    const previous = workspaceCallbackSessionsRef.current;
    workspaceCallbackSessionsRef.current = normalized;
    setWorkspaceCallbackSessions(normalized);

    const workspaceId = savedWorkspaceIdFromSearch(currentLocation().search);
    if (!workspaceId || hydratedWorkspaceIdRef.current !== workspaceId) {
      try {
        for (const name of previous) {
          const snapshot = globalCallbackSnapshotRef.current;
          if (!normalized.includes(name) && snapshot.onHoldSessions?.includes(name)
            && !snapshot.callbackSessions.includes(name)) {
            await updateCallbackSessionHold(name, false);
          }
        }
      } catch (error) {
        workspaceCallbackSessionsRef.current = previous;
        setWorkspaceCallbackSessions(previous);
        throw error;
      }
      writeTemporaryCallbackSessions(temporaryTerminalKeyRef.current, normalized);
      return;
    }
    const revision = workspaceSessionRevision.current;
    if (revision?.workspaceId !== workspaceId) {
      workspaceCallbackSessionsRef.current = previous;
      setWorkspaceCallbackSessions(previous);
      throw new Error("Wait for this saved workspace to finish opening.");
    }

    setWorkspaceCallbackBusy(true);
    try {
      const updated = await updateWorkspace(workspaceId, {
        callbackSessions: normalized,
        sessionRevision: revision.value,
        expectedUpdatedAt: canonicalWorkspace.current?.id === workspaceId
          ? canonicalWorkspace.current.updatedAt : undefined,
      });
      if (
        !appMounted.current
        || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
        || hydratedWorkspaceIdRef.current !== workspaceId
      ) return;
      if (canonicalWorkspace.current?.id === workspaceId
        && canonicalWorkspace.current.updatedAt > updated.updatedAt
      ) return;
      const saved = normalizeCallbackSessions(updated.callbackSessions);
      receiveWorkspaceSnapshot.current(updated);
      workspaceCallbackSessionsRef.current = saved;
      setWorkspaceCallbackSessions(saved);
      workspaceSessionRevision.current = {
        workspaceId,
        value: updated.sessionRevision,
      };
      setWorkspaceIdentity(updated);
      void refreshGlobalCallbackSnapshot();
      setWorkspaceSyncProblem((current) => (
        current?.kind === "save" ? null : current
      ));
    } catch (error) {
      if (
        appMounted.current
        && savedWorkspaceIdFromSearch(currentLocation().search) === workspaceId
      ) {
        workspaceCallbackSessionsRef.current = previous;
        setWorkspaceCallbackSessions(previous);
        setWorkspaceSyncProblem({
          kind: "save",
          message: workspaceErrorMessage(error, "Unable to save callback list"),
        });
      }
      if (error instanceof ApiRequestError && error.status === 409) {
        void getWorkspace(workspaceId).then((latest) => receiveWorkspaceSnapshot.current(latest))
          .catch(() => undefined);
      }
      throw error;
    } finally {
      if (appMounted.current) setWorkspaceCallbackBusy(false);
    }
  }, [refreshGlobalCallbackSnapshot, setWorkspaceIdentity, updateCallbackSessionHold]);

  const toggleWorkspaceCallbackSession = useCallback(async (sessionName: string) => {
    const current = workspaceCallbackSessionsRef.current;
    const next = current.includes(sessionName)
      ? current.filter((item) => item !== sessionName)
      : [...current, sessionName];
    await updateWorkspaceCallbackSessions(next);
  }, [updateWorkspaceCallbackSessions]);

  const updateGlobalCallbackSessions = useCallback(async (
    nextSessions: readonly string[],
  ) => {
    const normalized = normalizeCallbackSessions(nextSessions);
    const previous = globalCallbackSnapshotRef.current;
    setGlobalCallbackBusy(true);
    try {
      const updated = await replaceGlobalCallbackSessions(
        normalized,
        previous.sessionRevision,
      );
      if (!appMounted.current) return;
      applyGlobalCallbackSnapshot(updated);
      setWorkspaceSyncProblem((current) => (
        current?.kind === "save" ? null : current
      ));
    } catch (error) {
      if (appMounted.current) {
        setWorkspaceSyncProblem({
          kind: "save",
          message: workspaceErrorMessage(error, "Unable to save global callback list"),
        });
      }
      if (error instanceof ApiRequestError && error.status === 409) {
        void refreshGlobalCallbackSnapshot();
      }
      throw error;
    } finally {
      if (appMounted.current) setGlobalCallbackBusy(false);
    }
  }, [applyGlobalCallbackSnapshot, refreshGlobalCallbackSnapshot]);

  const saveCustomCallbackGroup = useCallback(async (input: SaveCallbackGroupInput) => {
    try {
      const result = await saveCallbackGroup(input);
      if (appMounted.current) applyGlobalCallbackSnapshot(result.callbacks);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) void refreshGlobalCallbackSnapshot();
      throw error;
    }
  }, [applyGlobalCallbackSnapshot, refreshGlobalCallbackSnapshot]);

  const deleteCustomCallbackGroup = useCallback(async (group: CallbackCustomGroup, expectedRevision: number) => {
    try {
      const result = await deleteCallbackGroup(group, expectedRevision);
      if (appMounted.current) applyGlobalCallbackSnapshot(result.callbacks);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) void refreshGlobalCallbackSnapshot();
      throw error;
    }
  }, [applyGlobalCallbackSnapshot, refreshGlobalCallbackSnapshot]);

  const reviewCallbackSession = useCallback(async (sessionName: string) => {
    const current = currentLocation();
    const workspaceId = savedWorkspaceIdFromSearch(current.search);
    const localBefore = workspaceCallbackSessionsRef.current;
    const localAfter = localBefore.filter((name) => name !== sessionName);
    const snapshot = globalCallbackSnapshotRef.current;
    const serverOwnsEntry = snapshot.globalCallbackSessions.includes(sessionName)
      || snapshot.callbackMessages?.some((message) => (
        message.sessionName === sessionName && message.reviewedAt === null
      ))
      || snapshot.workspaceCallbacks.some((source) => (
        source.sessions.includes(sessionName)
      ));

    // Temporary workspaces keep their callback queue in this browser only. If
    // the session is not present in the server snapshot, remove that local
    // marker without requiring a workspace-store write.
    if (!serverOwnsEntry && !workspaceId) {
      if (localAfter.length !== localBefore.length) {
        await updateWorkspaceCallbackSessions(localAfter);
      }
      return;
    }

    // A saved workspace may still be waiting for its global snapshot. Let the
    // existing workspace update path handle that local marker in the meantime.
    if (!serverOwnsEntry && workspaceId) {
      await updateWorkspaceCallbackSessions(localAfter);
      return;
    }

    setGlobalCallbackBusy(true);
    try {
      const updated = await reviewGlobalCallbackSession(
        sessionName,
        snapshot.sessionRevision,
      );
      if (!appMounted.current) return;
      applyGlobalCallbackSnapshot(updated);

      if (!workspaceId && localAfter.length !== localBefore.length) {
        workspaceCallbackSessionsRef.current = localAfter;
        setWorkspaceCallbackSessions(localAfter);
        writeTemporaryCallbackSessions(temporaryTerminalKeyRef.current, localAfter);
      }
      setWorkspaceSyncProblem((currentProblem) => (
        currentProblem?.kind === "save" ? null : currentProblem
      ));
    } catch (error) {
      setWorkspaceSyncProblem({
        kind: "save",
        message: workspaceErrorMessage(error, "Unable to review callback"),
      });
      if (error instanceof ApiRequestError && error.status === 409) {
        void refreshGlobalCallbackSnapshot();
      }
      throw error;
    } finally {
      if (appMounted.current) setGlobalCallbackBusy(false);
    }
  }, [applyGlobalCallbackSnapshot, refreshGlobalCallbackSnapshot, updateWorkspaceCallbackSessions]);

  const reviewAgentCallbackMessage = useCallback(async (id: string) => {
    setGlobalCallbackBusy(true);
    try {
      const result = await reviewCallbackMessage(id);
      if (appMounted.current) applyGlobalCallbackSnapshot(result.callbacks);
    } finally {
      if (appMounted.current) setGlobalCallbackBusy(false);
    }
  }, [applyGlobalCallbackSnapshot]);

  const syncLocation = useCallback(() => {
    const restoredLocation = currentLocation();
    const restoredBindings = readSessionHistoryBindings(
      window.history.state,
      restoredLocation,
    );
    const nextLocation = canonicalizeRenamedLocation(
      restoredLocation,
      sessionRenames.current,
      knownSessionsRef.current,
      restoredBindings,
    );
    const nextState = withSessionHistoryBindings(
      window.history.state,
      nextLocation,
      knownSessionsRef.current,
      sessionRenames.current,
      restoredBindings ? [restoredBindings] : [],
    );
    if (
      nextLocation.path !== restoredLocation.path
      || nextLocation.search !== restoredLocation.search
      || !sessionHistoryBindingsMatch(window.history.state, nextState)
    ) {
      window.history.replaceState(
        nextState,
        "",
        targetUrl(nextLocation.path, nextLocation.search),
      );
    }
    const savedWorkspaceId = savedWorkspaceIdFromSearch(nextLocation.search);
    if (savedWorkspaceId && hydratedWorkspaceIdRef.current !== savedWorkspaceId) {
      setLocation(nextLocation);
      return;
    }
    const route = parseSessionRoute(nextLocation.path);
    const orderedTabs = workspaceTabsFromSearch(
      nextLocation.search,
      route?.sessionName,
    );
    const orderedGroups = workspaceGroupsFromSearch(nextLocation.search, orderedTabs);
    const orderedParents = workspaceParentsFromSearch(nextLocation.search, orderedTabs);
    const orderedFolds = workspaceFoldsFromSearch(nextLocation.search, orderedTabs, orderedParents, orderedGroups);
    setWorkspace((current) => restoreWorkspaceTabs(
      current,
      route?.sessionName,
      orderedTabs,
      orderedGroups,
      orderedParents, orderedFolds,
    ));
    setLocation(nextLocation);
  }, []);

  const setConsoleBarVisibility = useCallback((bar: ConsoleBar, visible: boolean) => {
    setConsoleBars((current) => (
      current[bar] === visible ? current : { ...current, [bar]: visible }
    ));
  }, []);

  const toggleConsoleControls = useCallback(() => {
    setConsoleBars((current) => {
      const visible = !current.header && !current.stagedInput;
      return { ...current, header: visible, stagedInput: visible };
    });
  }, []);

  useEffect(() => {
    const update = () => {
      navigationGeneration.current += 1;
      const pending = pendingRecentsNavigation.current;
      const pendingWorkspace = pendingWorkspaceSnapshot.current;
      // Application Back carries the current workspace through older browser
      // entries. Those entries can predate Save and have no workspace ID.
      const carriedWorkspaceId = hydratedWorkspaceIdRef.current
        ?? savedWorkspaceIdFromSearch(locationRef.current.search);
      if (pending) {
        pendingRecentsNavigation.current = null;
        const overrides = pending.sessionId
          ? [{ name: pending.sessionName, sessionId: pending.sessionId }]
          : [];
        const restored = currentLocation();
        const restoredSearch = searchWithSavedWorkspaceId(
          searchWithWorkspaceState(
            restored.search,
            workspaceRef.current.openSessions,
            workspaceRef.current.groups,
            workspaceRef.current.parents ?? {}, workspaceRef.current.folds ?? [],
          ),
          carriedWorkspaceId,
        );
        if (pending.replaceRestoredEntry) {
          replaceLocation(
            withoutNewSessionReturn(withoutRecentsEntry(window.history.state)),
            sessionPath(pending.sessionName),
            restoredSearch,
            overrides,
          );
          syncLocation();
          return;
        }
        replaceLocation(
          window.history.state,
          restored.path,
          restoredSearch,
          overrides,
        );
        pushLocation(
          { [FROM_DASHBOARD_KEY]: true },
          sessionPath(pending.sessionName),
          restoredSearch,
          overrides,
        );
      } else {
        const restored = currentLocation();
        const restoredWorkspaceId = savedWorkspaceIdFromSearch(restored.search);
        const previousWorkspaceId = savedWorkspaceIdFromSearch(locationRef.current.search);
        const sameWorkspace = restoredWorkspaceId === previousWorkspaceId;
        const restoredWorkspace = pendingWorkspace
          ?? (sameWorkspace
            ? {
                openSessions: workspaceRef.current.openSessions,
                groups: workspaceRef.current.groups,
                parents: workspaceRef.current.parents,
                folds: workspaceRef.current.folds,
              }
            : null);
        if (!restoredWorkspace) {
          const savedWorkspaceId = savedWorkspaceIdFromSearch(restored.search);
          if (savedWorkspaceId) {
            setLocation(restored);
            void hydrateSavedWorkspace(savedWorkspaceId);
            return;
          }
          syncLocation();
          return;
        }
        pendingWorkspaceSnapshot.current = null;
        replaceLocation(
          window.history.state,
          restored.path,
          searchWithWorkspaceState(
            pendingWorkspace
              ? searchWithSavedWorkspaceId(restored.search, carriedWorkspaceId)
              : restored.search,
            restoredWorkspace.openSessions,
            restoredWorkspace.groups,
            restoredWorkspace.parents ?? {}, restoredWorkspace.folds ?? [],
          ),
        );
      }
      syncLocation();
    };
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, [hydrateSavedWorkspace, pushLocation, replaceLocation, syncLocation]);

  useEffect(() => {
    const browserLocation = currentLocation();
    if (
      browserLocation.path !== location.path
      || browserLocation.search !== location.search
    ) return;
    const savedWorkspaceId = savedWorkspaceIdFromSearch(location.search);
    if (!savedWorkspaceId) {
      recordWorkspaceGroupsSupport(null);
      setWorkspaceSyncProblem((current) => (
        current?.kind === "load" || current?.kind === "save" ? null : current
      ));
      setDismissedWorkspaceSyncProblem(null);
      workspaceHydrationRequest.current += 1;
      workspaceHydrationInFlight.current = null;
      setWorkspaceIdentity(null);
      if (hydratedWorkspaceIdRef.current !== null) {
        workspaceActivityCommit.current();
        setHydratedWorkspaceBinding(null);
        workspaceSessionRevision.current = null;
        failedWorkspaceActivity.current = null;
        lastSavedWorkspaceActivity.current = null;
      }
      return;
    }
    if (
      hydratedWorkspaceIdRef.current !== savedWorkspaceId
      && workspaceHydrationInFlight.current !== savedWorkspaceId
    ) {
      void hydrateSavedWorkspace(savedWorkspaceId);
    }
  }, [
    hydrateSavedWorkspace,
    location.search,
    recordWorkspaceGroupsSupport,
    setHydratedWorkspaceBinding,
    setWorkspaceIdentity,
  ]);

  const activeRoute = parseSessionRoute(location.path);
  const newSessionRoute = parseNewSessionRoute(location.path);
  const paneLayoutRoute = parsePaneLayoutRoute(location.path);
  const locationWorkspaceId = savedWorkspaceIdFromSearch(location.search);

  useLayoutEffect(() => {
    const current = currentLocation();
    if (isBareSessionIndexRoute(current.path)) {
      const savedId = savedWorkspaceIdFromSearch(current.search);
      if (savedId && workspaceSyncProblem?.kind !== "load") {
        if (hydratedWorkspaceIdRef.current !== savedId) return;
      }
      const fallbackTab = workspaceRef.current.openSessions[0];
      const normalizedPath = fallbackTab ? sessionPath(fallbackTab) : "/";
      replaceLocation(window.history.state, normalizedPath, current.search);
      syncLocation();
      return;
    }
    if (!isKnownAppRoute(current.path)) {
      replaceLocation(window.history.state, "/", current.search);
      setLocation({ path: "/", search: current.search });
      return;
    }
    if (isDashboardPath(current.path) && BASE_PATH && window.location.pathname === BASE_PATH) {
      replaceLocation(window.history.state, "/", current.search);
    }
  }, [
    hydratedWorkspaceId,
    location.path,
    location.search,
    replaceLocation,
    syncLocation,
    workspace.openSessions,
    workspaceSyncProblem?.kind,
  ]);
  const changeForkSyncSearch = useCallback((search: string) => {
    replaceLocation(window.history.state, currentLocation().path, search);
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const applyForkSyncSelection = useCallback((selection: ForkSyncSelection) => {
    const current = currentLocation();
    const sameWorkspace = savedWorkspaceIdFromSearch(current.search) === selection.workspaceId;
    const loadedSavedWorkspace = Boolean(selection.workspaceId && sameWorkspace
      && hydratedWorkspaceIdRef.current === selection.workspaceId);
    const sessionName = selection.view.kind === "session" ? selection.view.sessionName : undefined;
    const incomingLayout = selection.view.kind === "panes" ? selection.view.layout : null;
    const currentLayout = loadedSavedWorkspace && incomingLayout
      ? workspacePaneLayoutsRef.current.find((layout) => layout.id === incomingLayout.id) : null;
    const selectedLayout = currentLayout ?? incomingLayout;
    const tabs = loadedSavedWorkspace ? [...workspaceRef.current.openSessions] : [...selection.tabs];
    const requiredSessions = sessionName ? [sessionName] : selectedLayout ? workspacePaneSessions(selectedLayout) : [];
    for (const name of requiredSessions) if (!tabs.includes(name)) tabs.push(name);
    const nextWorkspace = restoreWorkspaceTabs(
      workspaceRef.current, sessionName, tabs,
      sameWorkspace ? workspaceRef.current.groups : [],
      sameWorkspace ? workspaceRef.current.parents ?? {} : {}, sameWorkspace ? workspaceRef.current.folds ?? [] : [],
    );
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    let layouts = sameWorkspace ? workspacePaneLayoutsRef.current : [];
    if (selection.view.kind === "panes") {
      // A selection must not overwrite a newer saved layout or resurrect
      // inactive tabs. The workspace stream remains authoritative for those.
      const layout = selectedLayout!;
      layouts = layouts.some((item) => item.id === layout.id)
        ? replaceWorkspacePaneLayout(layouts, layout) : [...layouts, layout];
      setActiveWorkspacePane(selection.view.activePaneId
        ? { layoutId: selection.view.layout.id, paneId: selection.view.activePaneId } : null);
    }
    layouts = reconcileWorkspacePaneLayouts(layouts, tabs);
    workspacePaneLayoutsRef.current = layouts;
    setWorkspacePaneLayouts(layouts);
    const search = searchWithSavedWorkspaceId(
      searchWithWorkspaceState(current.search, nextWorkspace.openSessions,
        nextWorkspace.groups, nextWorkspace.parents ?? {}, nextWorkspace.folds ?? []), selection.workspaceId,
    );
    const path = selection.view.kind === "session"
      ? sessionPath(selection.view.sessionName, Boolean(parseSessionRoute(current.path)?.recentsOpen))
      : paneLayoutPath(selection.view.layout.id);
    // Replace navigation only. Received selections never replay terminal input
    // or request keyboard/browser focus in the receiving view.
    replaceLocation(window.history.state, path, search);
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const forkSyncSelection = useMemo<ForkSyncSelection | null>(() => {
    if (locationWorkspaceId && hydratedWorkspaceId !== locationWorkspaceId) return null;
    const tabs = workspace.openSessions;
    if (activeRoute && tabs.includes(activeRoute.sessionName)) {
      return { workspaceId: locationWorkspaceId, tabs, view: { kind: "session", sessionName: activeRoute.sessionName } };
    }
    const layout = paneLayoutRoute && workspacePaneLayouts.find((item) => item.id === paneLayoutRoute.layoutId);
    if (!layout) return null;
    const panes = workspacePaneLeaves(layout.root);
    const activePaneId = (activeWorkspacePane?.layoutId === layout.id
      ? panes.find((pane) => pane.id === activeWorkspacePane.paneId)?.id : null)
      ?? panes[0]?.id ?? null;
    return {
      workspaceId: locationWorkspaceId, tabs,
      view: { kind: "panes", layout, activePaneId },
    };
  }, [activeRoute?.sessionName, paneLayoutRoute?.layoutId, locationWorkspaceId,
    hydratedWorkspaceId, workspace.openSessions, workspacePaneLayouts, activeWorkspacePane]);
  const workspaceViews = useWorkspaceViews(locationWorkspaceId, location.search, workspace.openSessions);
  const selectionSync = useForkSync(location.search, forkSyncSelection, applyForkSyncSelection, changeForkSyncSearch, workspaceViews.paused);
  const forkSync = { ...selectionSync, views: workspaceViews };

  useEffect(() => {
    writeLocalViewPreference(CONSOLE_BAR_VISIBILITY_KEY, JSON.stringify(consoleBars));
    writeLocalViewPreference(DESKTOP_TAB_ORIENTATION_KEY, desktopTabOrientation);
    writeLocalViewPreference(DESKTOP_TAB_RAIL_WIDTH_KEY, String(desktopTabRailWidth));
    writeLocalViewPreference(DESKTOP_TAB_ACTIONS_VISIBLE_KEY, String(desktopTabActionsVisible));
  }, [forkSync.active, consoleBars, desktopTabOrientation, desktopTabRailWidth, desktopTabActionsVisible]);

  const selectActiveWorkspacePane = useCallback((paneId: string) => {
    const route = parsePaneLayoutRoute(currentLocation().path);
    if (!route) return;
    setActiveWorkspacePane((previous) => previous?.layoutId === route.layoutId && previous.paneId === paneId
      ? previous : { layoutId: route.layoutId, paneId });
  }, []);
  const sessionNavigationHistory = useSessionNavigationHistory(
    locationWorkspaceId ?? temporaryTerminalKey,
    activeRoute?.sessionName ?? null,
    workspace.openSessions,
  );
  const renameSessionNavigationHistory = sessionNavigationHistory.rename;
  useEffect(() => {
    if (locationWorkspaceId) return;
    setWorkspaceCallbackSessions(readTemporaryCallbackSessions(temporaryTerminalKey));
  }, [locationWorkspaceId, temporaryTerminalKey]);
  const workspaceName = (
    locationWorkspaceId && activeWorkspaceIdentity?.id === locationWorkspaceId
      ? activeWorkspaceIdentity.name
      : null
  );
  const savedWorkspaceStructure = canonicalWorkspace.current;
  const workspaceStructurePending = Boolean(locationWorkspaceId
    && savedWorkspaceStructure?.id === locationWorkspaceId
    && !sameWorkspaceStructure({
      tabs: workspace.openSessions, groups: workspace.groups,
      parents: workspace.parents, folds: workspace.folds,
    }, savedWorkspaceStructure));
  const workspacePersistenceState: WorkspacePersistenceState = (
    !locationWorkspaceId
      ? "unsaved"
      : workspaceSyncProblem?.kind === "load" || workspaceSyncProblem?.kind === "save"
        ? "error"
        : hydratedWorkspaceId === locationWorkspaceId
          ? workspaceStructurePending
            ? "saving"
            : (workspaceGroupsSupported === false || workspaceGroupsPending)
              && workspace.groups.length > 0
            ? "limited"
            : "saved"
          : "loading"
  );
  const workspaceBindingPending = Boolean(locationWorkspaceId
    && hydratedWorkspaceId !== locationWorkspaceId);

  const recoveryByName = new Map(
    recoverableSessions.map((recovery) => [recovery.name, recovery]),
  );
  // Tabs with no live tmux session that the registry can still rebuild.
  const workspaceRecoveryTargets: WorkspaceRecreateTarget[] = workspace.openSessions
    .filter((sessionName) => (
      !knownSessions.some((session) => session.name === sessionName)
      && recoveryByName.has(sessionName)
    ))
    .map((sessionName) => ({
      name: sessionName,
      recovery: recoveryByName.get(sessionName),
    }));
  const openRecreateDialog = useCallback(() => setRecreateDialogOpen(true), []);

  useEffect(() => {
    const browserLocation = currentLocation();
    if (
      browserLocation.path !== location.path
      || browserLocation.search !== location.search
    ) return;
    const savedWorkspaceId = savedWorkspaceIdFromSearch(location.search);
    if (savedWorkspaceId && hydratedWorkspaceIdRef.current !== savedWorkspaceId) return;
    const route = parseSessionRoute(location.path);
    const orderedTabs = workspaceTabsFromSearch(location.search, route?.sessionName);
    const orderedGroups = workspaceGroupsFromSearch(location.search, orderedTabs);
    const orderedParents = workspaceParentsFromSearch(location.search, orderedTabs);
    const orderedFolds = workspaceFoldsFromSearch(location.search, orderedTabs, orderedParents, orderedGroups);
    setWorkspace((current) => restoreWorkspaceTabs(
      current,
      route?.sessionName,
      orderedTabs,
      orderedGroups,
      orderedParents, orderedFolds,
    ));

    const canonicalSearch = searchWithWorkspaceState(
      location.search,
      orderedTabs,
      orderedGroups,
      orderedParents, orderedFolds,
    );
    if (canonicalSearch === location.search) return;
    replaceLocation(
      window.history.state,
      location.path,
      canonicalSearch,
    );
    syncLocation();
  }, [location.path, location.search, replaceLocation, syncLocation]);

  const flushWorkspaceActivity = useCallback(() => {
    if (workspaceActivityRunning.current || !appMounted.current) return;
    const snapshot = queuedWorkspaceActivities.current.shift();
    if (!snapshot) return;
    workspaceActivityRunning.current = true;
    workspaceActivityInFlight.current = snapshot;

    const activityArgs = [
      snapshot.workspaceId,
      snapshot.tabs,
      snapshot.groups,
      snapshot.activeSession,
      snapshot.sessionRevision,
      snapshot.expectedUpdatedAt,
    ] as const;
    workspaceActivityCompletion.current = (snapshot.folds !== undefined
      ? updateWorkspaceActivity(...activityArgs, snapshot.parents, snapshot.folds)
      : snapshot.parents !== undefined
        ? updateWorkspaceActivity(...activityArgs, snapshot.parents)
        : updateWorkspaceActivity(...activityArgs)
    ).then((savedWorkspace) => {
      if (
        !appMounted.current
        || hydratedWorkspaceIdRef.current !== snapshot.workspaceId
        || savedWorkspaceIdFromSearch(currentLocation().search) !== snapshot.workspaceId
      ) return;
      if (Array.isArray(savedWorkspace.groups)
        && sameWorkspaceGroups(savedWorkspace.groups, snapshot.groups)
      ) {
        receiveWorkspaceSnapshot.current(savedWorkspace, snapshot);
        return;
      }
      const currentRevision = workspaceSessionRevision.current;
      if (
        currentRevision?.workspaceId === snapshot.workspaceId
        && currentRevision.value > snapshot.sessionRevision
      ) return;
      workspaceSessionRevision.current = {
        workspaceId: snapshot.workspaceId,
        value: savedWorkspace.sessionRevision,
      };
      canonicalWorkspace.current = savedWorkspace;
      const savedGroupsSupported = Array.isArray(savedWorkspace.groups);
      const savedGroups = savedWorkspace.groups ?? [];
      const groupsPersisted = savedGroupsSupported
        && sameWorkspaceGroups(savedGroups, snapshot.groups);
      recordWorkspaceGroupsSupport(savedGroupsSupported);
      setWorkspaceGroupsPending(!groupsPersisted && snapshot.groups.length > 0);
      setWorkspaceIdentity(savedWorkspace);
      lastSavedWorkspaceActivity.current = savedGroupsSupported && !groupsPersisted
        ? {
            ...snapshot,
            groups: savedGroups.map((group) => ({
              ...group,
              tabs: [...group.tabs],
            })),
          }
        : snapshot;
      if (failedWorkspaceActivity.current?.workspaceId === snapshot.workspaceId) {
        failedWorkspaceActivity.current = null;
        setWorkspaceSyncProblem((current) => (
          current?.kind === "save" ? null : current
        ));
      }
    }).catch((error: unknown) => {
      if (
        !appMounted.current
        || hydratedWorkspaceIdRef.current !== snapshot.workspaceId
        || savedWorkspaceIdFromSearch(currentLocation().search) !== snapshot.workspaceId
        || acknowledgedWorkspaceActivities.current.has(snapshot)
      ) return;
      if (error instanceof ApiRequestError && error.status === 404) {
        detachSavedWorkspace(
          "That workspace was deleted on another device. Its tabs remain open here as an unsaved workspace.",
        );
        return;
      }
      if (error instanceof ApiRequestError && error.status === 409) {
        // A content conflict can merge this browser's edits onto the latest
        // tabs. Native rename/transfer revision conflicts keep the existing
        // reload fence so an obsolete name cannot be added back.
        const newerRevision = workspaceSessionRevision.current;
        if (newerRevision?.workspaceId === snapshot.workspaceId
          && newerRevision.value > snapshot.sessionRevision
        ) return;
        if (snapshot.expectedUpdatedAt !== undefined) {
          void getWorkspace(snapshot.workspaceId).then((latest) => {
            if (!appMounted.current
              || hydratedWorkspaceIdRef.current !== snapshot.workspaceId
              || savedWorkspaceIdFromSearch(currentLocation().search) !== snapshot.workspaceId
            ) return;
            receiveWorkspaceSnapshot.current(latest, undefined, true);
          }).catch((refreshError: unknown) => {
            if (hydratedWorkspaceIdRef.current !== snapshot.workspaceId) return;
            setWorkspaceSyncProblem({
              kind: "save",
              message: workspaceErrorMessage(refreshError, "Unable to refresh workspace changes"),
            });
          });
          return;
        }
        const currentRevision = workspaceSessionRevision.current;
        if (
          currentRevision?.workspaceId === snapshot.workspaceId
          && currentRevision.value > snapshot.sessionRevision
        ) return;
        if (
          stagedWorkspaceActivity.current?.workspaceId === snapshot.workspaceId
          && stagedWorkspaceActivity.current.sessionRevision <= snapshot.sessionRevision
        ) {
          stagedWorkspaceActivity.current = null;
          if (workspaceActivityTimer.current !== null) {
            window.clearTimeout(workspaceActivityTimer.current);
            workspaceActivityTimer.current = null;
          }
        }
        queuedWorkspaceActivities.current = queuedWorkspaceActivities.current.filter(
          (activity) => (
            activity.workspaceId !== snapshot.workspaceId
            || activity.sessionRevision > snapshot.sessionRevision
          ),
        );
        if (
          failedWorkspaceActivity.current?.workspaceId === snapshot.workspaceId
          && failedWorkspaceActivity.current.sessionRevision <= snapshot.sessionRevision
        ) failedWorkspaceActivity.current = null;
        if (
          lastSavedWorkspaceActivity.current?.workspaceId === snapshot.workspaceId
          && lastSavedWorkspaceActivity.current.sessionRevision <= snapshot.sessionRevision
        ) lastSavedWorkspaceActivity.current = null;
        void hydrateSavedWorkspace(snapshot.workspaceId);
        return;
      }
      failedWorkspaceActivity.current = snapshot;
      setWorkspaceSyncProblem({
        kind: "save",
        message: workspaceErrorMessage(error, "Unable to save workspace changes"),
      });
    }).finally(() => {
      if (workspaceActivityInFlight.current === snapshot) {
        workspaceActivityInFlight.current = null;
      }
      workspaceActivityRunning.current = false;
      if (appMounted.current && queuedWorkspaceActivities.current.length > 0) {
        window.setTimeout(() => workspaceActivityFlush.current(), 0);
      }
    });
  }, [
    detachSavedWorkspace,
    hydrateSavedWorkspace,
    recordWorkspaceGroupsSupport,
    setWorkspaceIdentity,
  ]);

  workspaceActivityFlush.current = flushWorkspaceActivity;

  const commitStagedWorkspaceActivity = useCallback(() => {
    if (workspaceActivityTimer.current !== null) {
      window.clearTimeout(workspaceActivityTimer.current);
      workspaceActivityTimer.current = null;
    }
    const snapshot = stagedWorkspaceActivity.current;
    if (!snapshot) return;
    stagedWorkspaceActivity.current = null;
    const queued = queuedWorkspaceActivities.current;
    const lastQueued = queued.at(-1);
    if (lastQueued?.workspaceId === snapshot.workspaceId) {
      queued[queued.length - 1] = snapshot;
    } else {
      queued.push(snapshot);
    }
    workspaceActivityFlush.current();
  }, []);

  workspaceActivityCommit.current = commitStagedWorkspaceActivity;

  const queueWorkspaceActivity = useCallback((
    snapshot: WorkspaceActivitySnapshot,
    delay = WORKSPACE_ACTIVITY_DEBOUNCE_MS,
  ) => {
    if (sameWorkspaceActivity(stagedWorkspaceActivity.current, snapshot)) return;
    stagedWorkspaceActivity.current = snapshot;
    if (workspaceActivityTimer.current !== null) {
      window.clearTimeout(workspaceActivityTimer.current);
    }
    workspaceActivityTimer.current = window.setTimeout(() => {
      workspaceActivityCommit.current();
    }, delay);
  }, []);

  const currentWorkspaceActivitySnapshot = useCallback((): WorkspaceActivitySnapshot | null => {
    const workspaceId = hydratedWorkspaceIdRef.current;
    const sessionRevision = workspaceSessionRevision.current;
    const current = currentLocation();
    if (
      !workspaceId
      || workspaceActivitySuppressedFor.current === workspaceId
      || sessionRevision?.workspaceId !== workspaceId
      || savedWorkspaceIdFromSearch(current.search) !== workspaceId
    ) return null;

    const currentWorkspace = workspaceRef.current;
    const openSessions = currentWorkspace.openSessions;
    const folds = normalizeWorkspaceTabFolds(currentWorkspace.folds, openSessions, currentWorkspace.parents, currentWorkspace.groups);
    const route = parseSessionRoute(current.path);
    const liveNames = new Set(knownSessionsRef.current.map((session) => session.name));
    const activeSession = route && openSessions.includes(route.sessionName)
      ? route.sessionName
      : currentWorkspace.recentSessions.find((sessionName) => (
          openSessions.includes(sessionName) && liveNames.has(sessionName)
        )) ?? null;
    return {
      workspaceId,
      tabs: [...openSessions],
      groups: currentWorkspace.groups.map((group) => ({
        ...group,
        tabs: [...group.tabs],
      })),
      parents: currentWorkspace.parents
        ?? (canonicalWorkspace.current?.parents ? {} : undefined),
      folds: folds.length > 0
        ? folds
        : canonicalWorkspace.current?.folds?.length ? [] : undefined,
      activeSession,
      sessionRevision: sessionRevision.value,
      expectedUpdatedAt: canonicalWorkspace.current?.id === workspaceId
        ? canonicalWorkspace.current.updatedAt
        : undefined,
    };
  }, []);

  const applyWorkspaceSnapshot = useCallback((
    saved: SavedWorkspace,
    acknowledged?: WorkspaceActivitySnapshot,
    force = false,
  ) => {
    const current = currentLocation();
    if (hydratedWorkspaceIdRef.current !== saved.id
      || savedWorkspaceIdFromSearch(current.search) !== saved.id
    ) return;
    const previous = canonicalWorkspace.current;
    if (!previous || previous.id !== saved.id) return;
    if (saved.sessionRevision < previous.sessionRevision
      || (saved.sessionRevision === previous.sessionRevision && saved.updatedAt < previous.updatedAt)
      || (!acknowledged && !force && saved.sessionRevision === previous.sessionRevision
        && saved.updatedAt === previous.updatedAt)
    ) return;

    const local = workspaceRef.current;
    const route = parseSessionRoute(current.path);
    const pending = workspaceActivityInFlight.current;
    // The stream may acknowledge our own write before its HTTP reply arrives.
    const echo = acknowledged ?? (pending?.workspaceId === saved.id
      && pending.expectedUpdatedAt === previous.updatedAt
      && JSON.stringify(pending.tabs) === JSON.stringify(saved.tabs)
      && sameWorkspaceGroups(pending.groups, saved.groups ?? [])
      && sameWorkspaceParents(pending.parents, saved.parents)
      && sameWorkspaceTabFolds(pending.folds, saved.folds)
      && pending.activeSession === saved.activeSession ? pending : undefined);
    if (echo) acknowledgedWorkspaceActivities.current.add(echo);
    const base = echo ?? previous;
    const sameIdentityRevision = saved.sessionRevision === previous.sessionRevision;
    const merged = sameIdentityRevision
      ? rebaseWorkspaceEdits(base, { tabs: local.openSessions, groups: local.groups, parents: local.parents, folds: local.folds }, saved)
      : { tabs: saved.tabs, groups: saved.groups ?? [], parents: saved.parents, folds: saved.folds };
    const previousActive = echo?.activeSession ?? lastSavedWorkspaceActivity.current?.activeSession;
    const activeChangedLocally = sameIdentityRevision && previousActive !== undefined
      && (route?.sessionName ?? null) !== previousActive;
    let path = current.path;
    if (route && !merged.tabs.includes(route.sessionName)) {
      const oldIndex = local.openSessions.indexOf(route.sessionName);
      const neighbor = merged.tabs[Math.max(0, Math.min(oldIndex, merged.tabs.length - 1))];
      path = neighbor ? sessionPath(neighbor, route.recentsOpen) : "/";
    }
    const layouts = reconcileWorkspacePaneLayouts(saved.paneLayouts ?? [], merged.tabs);
    const paneRoute = parsePaneLayoutRoute(path);
    if (paneRoute && !layouts.some((layout) => layout.id === paneRoute.layoutId)) {
      path = merged.tabs[0] ? sessionPath(merged.tabs[0]) : "/";
    }
    const nextRoute = parseSessionRoute(path);
    const recentSessions = local.recentSessions.filter((name) => (
      !previous.tabs.includes(name) || merged.tabs.includes(name)
    ));
    const nextWorkspace = restoreWorkspaceTabs(
      { ...local, recentSessions }, nextRoute?.sessionName, merged.tabs, merged.groups, merged.parents ?? {}, merged.folds ?? [],
    );
    canonicalWorkspace.current = saved;
    workspaceSessionRevision.current = { workspaceId: saved.id, value: saved.sessionRevision };
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    setWorkspaceIdentity(saved);
    recordWorkspaceGroupsSupport(Array.isArray(saved.groups));
    setWorkspaceGroupsPending(false);
    workspacePaneLayoutsRef.current = layouts;
    setWorkspacePaneLayouts(layouts);
    workspaceCallbackSessionsRef.current = normalizeCallbackSessions(saved.callbackSessions);
    setWorkspaceCallbackSessions(workspaceCallbackSessionsRef.current);

    if (stagedWorkspaceActivity.current?.workspaceId === saved.id) {
      stagedWorkspaceActivity.current = null;
      if (workspaceActivityTimer.current !== null) window.clearTimeout(workspaceActivityTimer.current);
      workspaceActivityTimer.current = null;
    }
    const readyToSave = queuedWorkspaceActivities.current.some((item) => item.workspaceId === saved.id);
    queuedWorkspaceActivities.current = queuedWorkspaceActivities.current.filter(
      (item) => item.workspaceId !== saved.id,
    );
    failedWorkspaceActivity.current = null;
    lastSavedWorkspaceActivity.current = {
      workspaceId: saved.id,
      tabs: saved.tabs,
      groups: saved.groups ?? [],
      parents: saved.parents,
      folds: saved.folds,
      // Viewing a remote update does not broadcast this browser's selection.
      activeSession: activeChangedLocally
        ? (previousActive ?? null)
        : nextRoute?.sessionName ?? currentWorkspaceActivitySnapshot()?.activeSession ?? null,
      sessionRevision: saved.sessionRevision,
      expectedUpdatedAt: saved.updatedAt,
    };
    setWorkspaceSyncProblem((problem) => problem?.kind === "save" ? null : problem);
    const search = searchWithWorkspaceState(current.search, merged.tabs, merged.groups, merged.parents ?? {}, merged.folds ?? []);
    if (path !== current.path || search !== current.search) {
      replaceLocation(window.history.state, path, search);
      setLocation({ path, search });
    }
    const nextActivity = currentWorkspaceActivitySnapshot();
    if (nextActivity && !sameWorkspaceActivity(lastSavedWorkspaceActivity.current, nextActivity)) {
      queueWorkspaceActivity(nextActivity, readyToSave ? 0 : WORKSPACE_ACTIVITY_DEBOUNCE_MS);
    }
  }, [currentWorkspaceActivitySnapshot, queueWorkspaceActivity, recordWorkspaceGroupsSupport,
    replaceLocation, setWorkspaceIdentity]);
  receiveWorkspaceSnapshot.current = applyWorkspaceSnapshot;

  useEffect(() => {
    if (!hydratedWorkspaceId || hydratedWorkspaceId !== locationWorkspaceId) return;
    const workspaceId = hydratedWorkspaceId;
    let stopped = false;
    let polling: number | undefined;
    const onWorkspace = (saved: SavedWorkspace | null) => {
      if (stopped) return;
      if (saved) receiveWorkspaceSnapshot.current(saved);
      else detachSavedWorkspace("That workspace was deleted on another device. Its tabs remain open here as an unsaved workspace.");
    };
    const refresh = () => {
      void refreshGlobalCallbackSnapshot();
      void getWorkspace(workspaceId).then(onWorkspace).catch((error: unknown) => {
        if (!stopped && error instanceof ApiRequestError && error.status === 404) onWorkspace(null);
      });
    };
    const startPolling = () => {
      if (!stopped && polling === undefined) polling = window.setInterval(refresh, 4000);
    };
    let unsubscribe = () => {};
    try {
      unsubscribe = subscribeToWorkspace(workspaceId, {
        onWorkspace,
        onCallbacks: applyGlobalCallbackSnapshot,
        onStatus: (status) => {
          if (status === "error") startPolling();
          if (status === "open" && polling !== undefined) {
            window.clearInterval(polling);
            polling = undefined;
          }
        },
      });
    } catch { startPolling(); }
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      stopped = true;
      unsubscribe();
      if (polling !== undefined) window.clearInterval(polling);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [applyGlobalCallbackSnapshot, detachSavedWorkspace, hydratedWorkspaceId,
    locationWorkspaceId, refreshGlobalCallbackSnapshot]);

  useEffect(() => {
    const saveLatestWorkspaceActivity = () => {
      const snapshot = currentWorkspaceActivitySnapshot();
      if (
        !snapshot
        || sameWorkspaceActivity(lastSavedWorkspaceActivity.current, snapshot)
      ) return;
      persistWorkspaceActivityOnPageHide(
        snapshot,
        workspaceGroupsSupportedRef.current !== false,
      );
    };

    window.addEventListener("pagehide", saveLatestWorkspaceActivity);
    return () => window.removeEventListener("pagehide", saveLatestWorkspaceActivity);
  }, [currentWorkspaceActivitySnapshot]);

  useEffect(() => {
    const snapshot = currentWorkspaceActivitySnapshot();
    if (
      !snapshot
      || hydratedWorkspaceId !== snapshot.workspaceId
    ) return;
    if (
      sameWorkspaceActivity(lastSavedWorkspaceActivity.current, snapshot)
      && !failedWorkspaceActivity.current
    ) return;
    const saved = canonicalWorkspace.current;
    const structureChanged = saved?.id === snapshot.workspaceId
      && !sameWorkspaceStructure(snapshot, saved);
    queueWorkspaceActivity(snapshot, structureChanged ? 0 : WORKSPACE_ACTIVITY_DEBOUNCE_MS);
  }, [
    currentWorkspaceActivitySnapshot,
    hydratedWorkspaceId,
    knownSessions,
    location.path,
    location.search,
    queueWorkspaceActivity,
    workspace.groups,
    workspace.parents,
    workspace.folds,
    workspaceGroupsPending,
    workspaceGroupsSupported,
    workspace.openSessions,
    workspace.recentSessions,
  ]);

  useEffect(() => {
    if (
      workspaceGroupsSupported !== false
      || workspace.groups.length === 0
      || hydratedWorkspaceId === null
    ) return;

    const probeWorkspaceGroups = () => {
      if (workspaceGroupsProbeInFlight.current) return;
      const workspaceId = hydratedWorkspaceIdRef.current;
      if (!workspaceId || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId) {
        return;
      }
      const probeToken = Symbol("workspace-groups-probe");
      workspaceGroupsProbeInFlight.current = probeToken;
      void getWorkspace(workspaceId).then((savedWorkspace) => {
        if (
          !appMounted.current
          || hydratedWorkspaceIdRef.current !== workspaceId
          || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
          || !Array.isArray(savedWorkspace.groups)
        ) return;

        recordWorkspaceGroupsSupport(true);
        const snapshot = currentWorkspaceActivitySnapshot();
        if (!snapshot) return;
        if (sameWorkspaceGroups(savedWorkspace.groups, snapshot.groups)) {
          setWorkspaceGroupsPending(false);
          return;
        }
        setWorkspaceGroupsPending(true);
        queueWorkspaceActivity(snapshot, 0);
      }).catch(() => {
        // Capability checks are opportunistic; ordinary saves still report real failures.
      }).finally(() => {
        if (workspaceGroupsProbeInFlight.current === probeToken) {
          workspaceGroupsProbeInFlight.current = null;
        }
      });
    };
    const probeWhenVisible = () => {
      if (document.visibilityState === "visible") probeWorkspaceGroups();
    };

    window.addEventListener("focus", probeWorkspaceGroups);
    document.addEventListener("visibilitychange", probeWhenVisible);
    return () => {
      window.removeEventListener("focus", probeWorkspaceGroups);
      document.removeEventListener("visibilitychange", probeWhenVisible);
    };
  }, [
    currentWorkspaceActivitySnapshot,
    hydratedWorkspaceId,
    queueWorkspaceActivity,
    recordWorkspaceGroupsSupport,
    workspace.groups.length,
    workspaceGroupsSupported,
  ]);

  const openSession = useCallback((sessionName: string) => {
    checkSessionReady(sessionName);
    const nextWorkspace = visitWorkspaceSession(workspace, sessionName);
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    const current = currentLocation();
    const nextSearch = searchWithWorkspaceState(
      current.search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    const liveSession = knownSessionsRef.current.find((session) => (
      session.name === sessionName
    ));
    const overrides = liveSession
      ? [{ name: sessionName, sessionId: liveSession.id }]
      : [];
    replaceLocation(
      window.history.state,
      current.path,
      nextSearch,
      overrides,
    );
    pushLocation(
      { [FROM_DASHBOARD_KEY]: true },
      sessionPath(sessionName),
      nextSearch,
      overrides,
    );
    syncLocation();
  }, [checkSessionReady, pushLocation, replaceLocation, syncLocation, workspace]);

  const openSessionInput = useCallback((sessionName: string) => {
    setMobileConsoleMode("input");
    openSession(sessionName);
  }, [openSession]);

  const resumeWorkspace = useCallback(() => {
    const currentWorkspace = workspaceRef.current;
    const liveNames = new Set(knownSessionsRef.current.map((session) => session.name));
    // Ordering ignoring liveness; also the fallback when nothing is running.
    const orderedReturn = currentWorkspace.recentSessions.find(
      (sessionName) => currentWorkspace.openSessions.includes(sessionName),
    ) ?? currentWorkspace.openSessions.at(-1);
    const target = hydratedWorkspaceIdRef.current
      ? currentWorkspace.recentSessions.find((sessionName) => (
          currentWorkspace.openSessions.includes(sessionName)
          && liveNames.has(sessionName)
        )) ?? currentWorkspace.openSessions.find((sessionName) => liveNames.has(sessionName))
          ?? orderedReturn
      : orderedReturn;
    if (target) openSession(target);
  }, [openSession]);

  const openNewSession = useCallback(() => {
    const current = currentLocation();
    if (parseNewSessionRoute(current.path)) return;
    const nextSearch = searchWithWorkspaceState(
      current.search,
      workspace.openSessions,
      workspace.groups,
      workspace.parents ?? {}, workspace.folds ?? [],
    );
    const currentRoute = parseSessionRoute(current.path);
    if (currentRoute && !currentRoute.recentsOpen) {
      replaceLocation(
        {
          ...historyStateRecord(window.history.state),
          [NEW_SESSION_RETURN_SESSION_KEY]: currentRoute.sessionName,
        },
        newSessionPath(),
        nextSearch,
      );
      syncLocation();
      return;
    }
    replaceLocation(
      window.history.state,
      current.path,
      nextSearch,
    );
    pushLocation(
      { [FROM_DASHBOARD_KEY]: true },
      newSessionPath(),
      nextSearch,
    );
    syncLocation();
  }, [pushLocation, replaceLocation, syncLocation, workspace]);

  const setNewSessionViewActive = useCallback((
    viewToken: NewSessionViewToken,
    active: boolean,
  ) => {
    if (active) {
      activeNewSessionView.current = viewToken;
    } else if (activeNewSessionView.current === viewToken) {
      activeNewSessionView.current = null;
    }
  }, []);

  const completeNewSession = useCallback((
    sessionName: string,
    sessionId: string,
    viewToken: NewSessionViewToken,
  ) => {
    const current = currentLocation();
    const newRoute = parseNewSessionRoute(current.path);
    const ownsCurrentView = Boolean(newRoute)
      && activeNewSessionView.current === viewToken;
    const currentWorkspace = workspaceRef.current;
    const nextWorkspace = ownsCurrentView
      ? visitWorkspaceSession(currentWorkspace, sessionName)
      : {
          ...currentWorkspace,
          openSessions: currentWorkspace.openSessions.includes(sessionName)
            ? currentWorkspace.openSessions
            : [...currentWorkspace.openSessions, sessionName],
        };
    workspaceRef.current = nextWorkspace;
    if (
      pendingWorkspaceSnapshot.current
      && !pendingWorkspaceSnapshot.current.openSessions.includes(sessionName)
    ) {
      pendingWorkspaceSnapshot.current = {
        ...pendingWorkspaceSnapshot.current,
        openSessions: [...pendingWorkspaceSnapshot.current.openSessions, sessionName],
      };
    }
    setWorkspace(nextWorkspace);
    const nextSearch = searchWithWorkspaceState(
      current.search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    const state = window.history.state as Record<string, unknown> | null;

    if (ownsCurrentView && newRoute?.recentsOpen && state?.[RECENTS_ENTRY_KEY] === true) {
      pendingRecentsNavigation.current = {
        sessionName,
        sessionId,
        replaceRestoredEntry: state[FROM_DASHBOARD_KEY] !== true,
      };
      if (state[FROM_DASHBOARD_KEY] === true) {
        window.history.go(-2);
      } else {
        window.history.back();
      }
      return;
    }

    replaceLocation(
      ownsCurrentView
        ? withoutNewSessionReturn(window.history.state)
        : window.history.state,
      ownsCurrentView ? sessionPath(sessionName) : current.path,
      nextSearch,
      [{ name: sessionName, sessionId }],
    );
    syncLocation();
    void refreshGlobalCallbackSnapshot();
  }, [refreshGlobalCallbackSnapshot, replaceLocation, syncLocation]);

  const createQuickSession = useCallback(async () => {
    if (quickSessionCreating.current || workspaceBindingPending) return;
    quickSessionCreating.current = true;
    setQuickSessionBusy(true);
    setQuickSessionError(null);

    let memory = loadWorkspaceMemory(window.localStorage);
    const observedMemory = observeSessionWorkspaces(memory, knownSessionsRef.current);
    if (observedMemory !== memory) {
      memory = observedMemory;
      persistWorkspaceMemory(window.localStorage, memory);
    }
    const selection = selectQuickSessionWorkspace(memory);

    try {
      const created = await createSession(undefined, theme, selection?.path);
      if (selection) {
        persistWorkspaceMemory(
          window.localStorage,
          recordWorkspaceLaunch(memory, selection.path),
        );
      }
      if (!appMounted.current) return;

      const current = currentLocation();
      const currentWorkspace = workspaceRef.current;
      const nextWorkspace = visitWorkspaceSession(currentWorkspace, created.name);
      workspaceRef.current = nextWorkspace;
      if (
        pendingWorkspaceSnapshot.current
        && !pendingWorkspaceSnapshot.current.openSessions.includes(created.name)
      ) {
        pendingWorkspaceSnapshot.current = {
          ...pendingWorkspaceSnapshot.current,
          openSessions: [...pendingWorkspaceSnapshot.current.openSessions, created.name],
        };
      }
      setWorkspace(nextWorkspace);
      replaceLocation(
        parseNewSessionRoute(current.path)
          ? withoutNewSessionReturn(window.history.state)
          : window.history.state,
        sessionPath(created.name),
        searchWithWorkspaceState(
          current.search,
          nextWorkspace.openSessions,
          nextWorkspace.groups,
          nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
        ),
        [{ name: created.name, sessionId: created.id }],
      );
      syncLocation();
    } catch (creationError) {
      if (appMounted.current) {
        setQuickSessionError(
          creationError instanceof Error
            ? creationError.message
            : "Unable to create a quick temporary session",
        );
      }
    } finally {
      quickSessionCreating.current = false;
      if (appMounted.current) setQuickSessionBusy(false);
    }
  }, [replaceLocation, syncLocation, theme, workspaceBindingPending]);

  const completeCopiedSession = useCallback((
    sourceName: string,
    sessionName: string,
    sessionId: string,
    placement: "sibling" | "child" = "sibling",
  ) => {
    const current = currentLocation();
    const route = parseSessionRoute(current.path);
    const ownsCurrentView = route?.sessionName === sourceName && !route.recentsOpen;
    const currentWorkspace = workspaceRef.current;
    const insertedWorkspace = insertWorkspaceSessionAfter(
      currentWorkspace,
      sourceName,
      sessionName,
      placement,
    );
    const nextWorkspace = ownsCurrentView
      ? visitWorkspaceSession(insertedWorkspace, sessionName)
      : insertedWorkspace;
    workspaceRef.current = nextWorkspace;
    if (pendingWorkspaceSnapshot.current) {
      pendingWorkspaceSnapshot.current = insertWorkspaceSessionAfter(
        pendingWorkspaceSnapshot.current,
        sourceName,
        sessionName,
        placement,
      );
    }
    setWorkspace(nextWorkspace);
    replaceLocation(
      window.history.state,
      ownsCurrentView ? sessionPath(sessionName) : current.path,
      searchWithWorkspaceState(
        current.search,
        nextWorkspace.openSessions,
        nextWorkspace.groups,
        nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
      ),
      [{ name: sessionName, sessionId }],
    );
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const finishSessionSwitch = useCallback((
    sessionName: string,
    nextWorkspace: SessionWorkspaceState,
  ) => {
    checkSessionReady(sessionName);
    workspaceRef.current = nextWorkspace;
    const current = currentLocation();
    const route = parseSessionRoute(current.path);
    const newRoute = parseNewSessionRoute(current.path);
    const nextSearch = searchWithWorkspaceState(
      current.search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    const liveSession = knownSessionsRef.current.find((session) => (
      session.name === sessionName
    ));
    const overrides = liveSession
      ? [{ name: sessionName, sessionId: liveSession.id }]
      : [];
    if (route?.sessionName === sessionName && !route.recentsOpen) {
      if (nextSearch !== current.search) {
        replaceLocation(
          window.history.state,
          sessionPath(sessionName),
          nextSearch,
          overrides,
        );
        syncLocation();
      }
      return;
    }

    const state = window.history.state as Record<string, unknown> | null;
    if ((route?.recentsOpen || newRoute?.recentsOpen) && state?.[RECENTS_ENTRY_KEY] === true) {
      if (route?.sessionName === sessionName) {
        pendingWorkspaceSnapshot.current = {
          openSessions: [...nextWorkspace.openSessions],
          groups: nextWorkspace.groups,
          parents: nextWorkspace.parents,
          folds: nextWorkspace.folds,
        };
        window.history.back();
        return;
      }
      if (state[FROM_DASHBOARD_KEY] === true) {
        // Collapse dashboard -> console -> Recents back to dashboard -> console.
        // Pushing after the two-step Back also discards the stale Recents entry.
        pendingRecentsNavigation.current = {
          sessionName,
        };
        window.history.go(-2);
      } else if (newRoute?.recentsOpen) {
        pendingRecentsNavigation.current = {
          sessionName,
          replaceRestoredEntry: true,
        };
        window.history.back();
      } else {
        replaceLocation(
          withoutRecentsEntry(state),
          sessionPath(sessionName),
          nextSearch,
          overrides,
        );
        syncLocation();
      }
      return;
    }

    replaceLocation(
      newRoute
        ? withoutNewSessionReturn(window.history.state)
        : window.history.state,
      sessionPath(sessionName),
      nextSearch,
      overrides,
    );
    syncLocation();
  }, [checkSessionReady, replaceLocation, syncLocation]);

  const switchSession = useCallback((sessionName: string) => {
    const nextWorkspace = visitWorkspaceSession(workspaceRef.current, sessionName);
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    finishSessionSwitch(sessionName, nextWorkspace);
  }, [finishSessionSwitch]);

  const navigateSessionHistory = (direction: "back" | "forward") => {
    const sessionName = sessionNavigationHistory.navigate(direction);
    if (!sessionName) return;
    closeModalTabSearch();
    switchSession(sessionName);
  };

  const addSessionToWorkspace = useCallback((sessionName: string, open: boolean) => {
    const liveSession = knownSessionsRef.current.find((session) => (
      session.name === sessionName
    ));
    const recoverableSession = liveSession ? undefined : recoverableSessionsRef.current.find(
      (record) => record.name === sessionName,
    );
    if (!liveSession && !recoverableSession) return;
    const currentWorkspace = workspaceRef.current;
    const nextWorkspace = open
      ? visitWorkspaceSession(currentWorkspace, sessionName)
      : currentWorkspace.openSessions.includes(sessionName)
        ? currentWorkspace
        : {
            ...currentWorkspace,
            openSessions: [...currentWorkspace.openSessions, sessionName],
          };
    if (nextWorkspace === currentWorkspace && !open) return;

    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    if (open) {
      finishSessionSwitch(sessionName, nextWorkspace);
      return;
    }

    const current = currentLocation();
    const nextSearch = searchWithWorkspaceState(
      current.search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    replaceLocation(
      window.history.state,
      current.path,
      nextSearch,
      liveSession ? [{ name: liveSession.name, sessionId: liveSession.id }] : [],
    );
    syncLocation();
  }, [finishSessionSwitch, replaceLocation, syncLocation]);

  const persistWorkspacePaneLayouts = useCallback(async (
    paneLayouts: WorkspacePaneLayout[],
  ) => {
    const current = currentLocation();
    const workspaceId = savedWorkspaceIdFromSearch(current.search);
    if (!workspaceId) {
      workspacePaneLayoutsRef.current = paneLayouts;
      setWorkspacePaneLayouts(paneLayouts);
      return;
    }
    const revision = workspaceSessionRevision.current;
    if (
      hydratedWorkspaceIdRef.current !== workspaceId
      || revision?.workspaceId !== workspaceId
    ) {
      throw new Error("Wait for this saved workspace to finish opening.");
    }
    if (workspacePaneLayoutsBusy) {
      throw new Error("An earlier pane layout change is still saving.");
    }
    setWorkspacePaneLayoutsBusy(true);
    try {
      const updated = await updateWorkspace(workspaceId, {
        paneLayouts,
        sessionRevision: revision.value,
        expectedUpdatedAt: canonicalWorkspace.current?.id === workspaceId
          ? canonicalWorkspace.current.updatedAt : undefined,
      });
      if (
        !appMounted.current
        || savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId
      ) return;
      if (canonicalWorkspace.current?.id === workspaceId
        && canonicalWorkspace.current.updatedAt > updated.updatedAt
      ) return;
      const savedLayouts = reconcileWorkspacePaneLayouts(
        updated.paneLayouts ?? paneLayouts,
        workspaceRef.current.openSessions,
      );
      receiveWorkspaceSnapshot.current(updated);
      workspacePaneLayoutsRef.current = savedLayouts;
      setWorkspacePaneLayouts(savedLayouts);
      workspaceSessionRevision.current = {
        workspaceId,
        value: updated.sessionRevision,
      };
      setWorkspaceIdentity(updated);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) {
        void getWorkspace(workspaceId).then((latest) => receiveWorkspaceSnapshot.current(latest))
          .catch(() => undefined);
      }
      throw error;
    } finally {
      if (appMounted.current) setWorkspacePaneLayoutsBusy(false);
    }
  }, [setWorkspaceIdentity, workspacePaneLayoutsBusy]);

  const selectWorkspacePaneLayout = useCallback((layoutId: string) => {
    if (!workspacePaneLayoutsRef.current.some((layout) => layout.id === layoutId)) return;
    const current = currentLocation();
    replaceLocation(window.history.state, paneLayoutPath(layoutId), current.search);
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const createWorkspacePaneView = useCallback(async () => {
    if (workspacePaneLayoutsRef.current.length >= 16 || workspacePaneLayoutsBusy) return;
    const current = currentLocation();
    const route = parseSessionRoute(current.path);
    const initialSession = route?.sessionName
      ?? workspaceRef.current.recentSessions.find((sessionName) => (
        workspaceRef.current.openSessions.includes(sessionName)
      ))
      ?? workspaceRef.current.openSessions[0]
      ?? null;
    const created = createWorkspacePaneLayout(
      workspacePaneLayoutsRef.current,
      initialSession,
    );
    const nextLayouts = [...workspacePaneLayoutsRef.current, created];
    await persistWorkspacePaneLayouts(nextLayouts);
    selectWorkspacePaneLayout(created.id);
  }, [persistWorkspacePaneLayouts, selectWorkspacePaneLayout, workspacePaneLayoutsBusy]);

  const updateWorkspacePaneView = useCallback(async (
    nextLayout: WorkspacePaneLayout,
  ) => {
    const nextLayouts = replaceWorkspacePaneLayout(
      workspacePaneLayoutsRef.current,
      nextLayout,
    );
    await persistWorkspacePaneLayouts(nextLayouts);
  }, [persistWorkspacePaneLayouts]);

  const commitWorkspaceStructure = useCallback((nextWorkspace: SessionWorkspaceState) => {
    nextWorkspace = withWorkspaceTabFolds(nextWorkspace);
    if (nextWorkspace === workspaceRef.current) return;
    workspaceRef.current = nextWorkspace;
    if (pendingWorkspaceSnapshot.current) {
      pendingWorkspaceSnapshot.current = {
        openSessions: [...nextWorkspace.openSessions],
        groups: nextWorkspace.groups,
        parents: nextWorkspace.parents,
        folds: nextWorkspace.folds,
      };
    }
    setWorkspace(nextWorkspace);
    const current = currentLocation();
    replaceLocation(
      window.history.state,
      current.path,
      searchWithWorkspaceState(
        current.search,
        nextWorkspace.openSessions,
        nextWorkspace.groups,
        nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
      ),
    );
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const moveSessionTab = useCallback((sessionName: string, targetIndex: number) => {
    const nextWorkspace = moveWorkspaceSession(
      workspaceRef.current,
      sessionName,
      targetIndex,
    );
    commitWorkspaceStructure(nextWorkspace);
  }, [commitWorkspaceStructure]);

  const moveSessionTabs = useCallback((sessionNames: string[], targetIndex: number) => {
    commitWorkspaceStructure(moveWorkspaceSessions(
      workspaceRef.current,
      sessionNames,
      targetIndex,
    ));
  }, [commitWorkspaceStructure]);

  const reparentSessionTab = useCallback((sessionName: string, parentName: string | null) => {
    const savedId = savedWorkspaceIdFromSearch(currentLocation().search);
    if (savedId && hydratedWorkspaceIdRef.current !== savedId) {
      throw new Error("Wait for the workspace to finish opening.");
    }
    const current = workspaceRef.current;
    if (!current.openSessions.includes(sessionName)
      || (parentName !== null && !current.openSessions.includes(parentName))) {
      throw new Error("The session or parent is no longer in this workspace.");
    }
    if (parentName !== null && workspaceSubtree(sessionName, current.openSessions, current.parents).includes(parentName)) {
      throw new Error("A session cannot be nested under itself or one of its children.");
    }
    commitWorkspaceStructure(reparentWorkspaceSession(current, sessionName, parentName));
  }, [commitWorkspaceStructure]);

  const sortSessionTabsByWorkingState = useCallback(() => {
    const workingSessionNames = new Set(
      knownSessionsRef.current
        .filter((session) => (
          session.agentState === "working" || session.agentState === "running_command"
        ))
        .map((session) => session.name),
    );
    commitWorkspaceStructure(stableSortWorkspaceSessionsByWorkingState(
      workspaceRef.current,
      workingSessionNames,
    ));
  }, [commitWorkspaceStructure]);

  const saveTabGroup = useCallback((group: WorkspaceTabGroup) => {
    commitWorkspaceStructure(setWorkspaceTabGroup(workspaceRef.current, group));
  }, [commitWorkspaceStructure]);

  const addTabsToGroup = useCallback((sessionNames: string[], groupId: string) => {
    commitWorkspaceStructure(addWorkspaceTabsToGroup(workspaceRef.current, sessionNames, groupId));
  }, [commitWorkspaceStructure]);

  const foldSessionTabs = useCallback((sessionNames: string[]) => {
    commitWorkspaceStructure(foldWorkspaceTabs(workspaceRef.current, sessionNames, crypto.randomUUID()));
  }, [commitWorkspaceStructure]);

  const unfoldSessionTabs = useCallback((foldId: string) => {
    commitWorkspaceStructure(unfoldWorkspaceTabs(workspaceRef.current, foldId));
  }, [commitWorkspaceStructure]);

  const deleteTabGroup = useCallback((groupId: string) => {
    commitWorkspaceStructure(removeWorkspaceTabGroup(workspaceRef.current, groupId));
  }, [commitWorkspaceStructure]);

  const toggleTabGroup = useCallback((groupId: string, collapsed: boolean) => {
    commitWorkspaceStructure(
      setWorkspaceTabGroupCollapsed(workspaceRef.current, groupId, collapsed),
    );
  }, [commitWorkspaceStructure]);

  const moveTabGroup = useCallback((groupId: string, direction: -1 | 1) => {
    commitWorkspaceStructure(moveWorkspaceTabGroup(workspaceRef.current, groupId, direction));
  }, [commitWorkspaceStructure]);

  const {
    presentation: tabSearchPresentation,
    open: openTabSearch,
    close: closeTabSearch,
    closeModal: closeModalTabSearch,
    setFloating: setTabSearchFloating,
  } = useWorkspaceTabSearch({
    path: location.path,
    workspaceId: locationWorkspaceId,
    temporaryTerminalKey,
    openSessionCount: workspace.openSessions.length,
    getLocation: currentLocation,
    workspaceRef,
  });
  const tabSearchOpen = tabSearchPresentation.open;

  useEffect(() => {
    const handleWorkspaceShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.isComposing
        || event.keyCode === 229
        || (tabSearchOpen && !tabSearchPresentation.floating)
        || isCompactWorkspaceViewport()
        || document.querySelector('[aria-modal="true"]')
        || !event.ctrlKey
        || !event.shiftKey
        || event.altKey
        || event.metaKey
      ) return;

      const current = currentLocation();
      const consoleRoute = parseSessionRoute(current.path);
      if (
        !consoleRoute
        && !parseNewSessionRoute(current.path)
        && !parsePaneLayoutRoute(current.path)
      ) return;

      const searchRequested = matchesDirectShortcut(
        event,
        shortcutBindings["workspace-find-tab"],
      );
      const togglesTabActions = matchesDirectShortcut(
        event,
        shortcutBindings["view-tab-actions"],
      );
      const togglesConsoleControls = consoleRoute
        && matchesDirectShortcut(event, shortcutBindings["view-toggle-console-controls"])
        && knownSessionsRef.current.some((session) => session.name === consoleRoute.sessionName);
      const opensNewSession = matchesDirectShortcut(
        event,
        shortcutBindings["workspace-new-session"],
      );
      const opensQuickSession = matchesDirectShortcut(
        event,
        shortcutBindings["workspace-quick-new-session"],
      );
      const togglesCallback = matchesDirectShortcut(
        event,
        shortcutBindings["workspace-callback"],
      );
      const direction = matchesDirectShortcut(
        event,
        shortcutBindings["workspace-previous-tab"],
      )
        ? -1
        : matchesDirectShortcut(event, shortcutBindings["workspace-next-tab"])
          ? 1
          : 0;
      const directIndex = Array.from({ length: 9 }, (_, index) => index).find((index) => (
        matchesDirectShortcut(
          event,
          shortcutBindings[
            `workspace-tab-${index + 1}` as keyof typeof shortcutBindings
          ],
        )
      )) ?? null;
      if (
        !searchRequested
        && !togglesTabActions
        && !togglesConsoleControls
        && !opensNewSession
        && !opensQuickSession
        && !togglesCallback
        && direction === 0
        && directIndex === null
      ) return;

      const currentWorkspace = workspaceRef.current;
      if (currentWorkspace.openSessions.length === 0) return;
      event.preventDefault();
      event.stopPropagation();

      if (togglesTabActions) {
        setDesktopTabActionsVisible(!desktopTabActionsVisible);
        return;
      }

      if (togglesConsoleControls) {
        if (!event.repeat) toggleConsoleControls();
        return;
      }

      if (opensQuickSession) {
        if (workspacePersistenceState !== "loading" && !event.repeat) {
          void createQuickSession();
        }
        return;
      }

      if (togglesCallback) {
        if (!event.repeat) {
          const route = parseSessionRoute(current.path);
          const paneRoute = parsePaneLayoutRoute(current.path);
          const targetSession = route?.sessionName
            ?? (paneRoute
              ? workspaceRef.current.recentSessions.find((name) => (
                workspaceRef.current.openSessions.includes(name)
              ))
              : null);
          if (targetSession) {
            void toggleWorkspaceCallbackSession(targetSession).catch((error: unknown) => {
              console.error("Unable to toggle callback session", error);
            });
          }
        }
        return;
      }

      if (opensNewSession) {
        if (workspacePersistenceState !== "loading" && !event.repeat) openNewSession();
        return;
      }

      if (searchRequested) {
        openTabSearch();
        return;
      }

      if (directIndex !== null) {
        const targetSession = currentWorkspace.openSessions[directIndex];
        if (targetSession) switchSession(targetSession);
        return;
      }

      const route = parseSessionRoute(current.path);
      const newSession = parseNewSessionRoute(current.path);
      const fallbackActive = newSession
        ? null
        : currentWorkspace.recentSessions.find((sessionName) => (
          currentWorkspace.openSessions.includes(sessionName)
        )) ?? null;
      const activeSession = route?.sessionName ?? fallbackActive;
      const currentIndex = activeSession
        ? currentWorkspace.openSessions.indexOf(activeSession)
        : -1;
      const nextIndex = currentIndex < 0
        ? direction > 0 ? 0 : currentWorkspace.openSessions.length - 1
        : (currentIndex + direction + currentWorkspace.openSessions.length)
          % currentWorkspace.openSessions.length;
      switchSession(currentWorkspace.openSessions[nextIndex]);
    };

    window.addEventListener("keydown", handleWorkspaceShortcut, true);
    return () => window.removeEventListener("keydown", handleWorkspaceShortcut, true);
  }, [
    createQuickSession,
    desktopTabActionsVisible,
    openNewSession,
    openTabSearch,
    setDesktopTabActionsVisible,
    shortcutBindings,
    switchSession,
    tabSearchOpen,
    tabSearchPresentation.floating,
    toggleConsoleControls,
    toggleWorkspaceCallbackSession,
    workspacePersistenceState,
  ]);

  const navigateToDashboard = useCallback((nextWorkspace: PendingWorkspaceSnapshot) => {
    const state = window.history.state as Record<string, unknown> | null;
    const route = parseSessionRoute(currentLocation().path);
    const newRoute = parseNewSessionRoute(currentLocation().path);
    const dashboardSearch = searchWithWorkspaceState(
      currentLocation().search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    if ((route?.recentsOpen || newRoute?.recentsOpen) && state?.[RECENTS_ENTRY_KEY] === true) {
      if (state[FROM_DASHBOARD_KEY] === true) {
        pendingWorkspaceSnapshot.current = {
          openSessions: [...nextWorkspace.openSessions],
          groups: nextWorkspace.groups,
          parents: nextWorkspace.parents,
          folds: nextWorkspace.folds,
        };
        window.history.go(-2);
      } else {
        replaceLocation(
          {},
          "/",
          dashboardSearch,
        );
        syncLocation();
      }
      return;
    }
    if (state?.[FROM_DASHBOARD_KEY] === true) {
      pendingWorkspaceSnapshot.current = {
        openSessions: [...nextWorkspace.openSessions],
        groups: nextWorkspace.groups,
        parents: nextWorkspace.parents,
        folds: nextWorkspace.folds,
      };
      window.history.back();
      return;
    }

    // A directly opened console has no dashboard entry to return to.
    replaceLocation({}, "/", dashboardSearch);
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const returnToDashboard = useCallback(() => {
    navigateToDashboard(workspaceRef.current);
  }, [navigateToDashboard]);

  const deleteWorkspacePaneView = useCallback(async (layoutId: string) => {
    const removed = workspacePaneLayoutsRef.current.find(
      (layout) => layout.id === layoutId,
    );
    const nextLayouts = workspacePaneLayoutsRef.current.filter(
      (layout) => layout.id !== layoutId,
    );
    await persistWorkspacePaneLayouts(nextLayouts);
    const target = removed
      ? workspacePaneSessions(removed).find((sessionName) => (
        workspaceRef.current.openSessions.includes(sessionName)
      ))
      : undefined;
    if (target) switchSession(target);
    else returnToDashboard();
  }, [persistWorkspacePaneLayouts, returnToDashboard, switchSession]);

  const exitWorkspacePaneView = useCallback(() => {
    const route = parsePaneLayoutRoute(currentLocation().path);
    const layout = route
      ? workspacePaneLayoutsRef.current.find((item) => item.id === route.layoutId)
      : undefined;
    const target = layout
      ? workspacePaneSessions(layout).find((sessionName) => (
        workspaceRef.current.openSessions.includes(sessionName)
      ))
      : undefined;
    const fallback = workspaceRef.current.recentSessions.find((sessionName) => (
      workspaceRef.current.openSessions.includes(sessionName)
    ));
    if (target || fallback) switchSession(target ?? fallback!);
    else returnToDashboard();
  }, [returnToDashboard, switchSession]);

  const closeNewSessionView = useCallback(() => {
    const returnSession = newSessionReturnSession(window.history.state);
    if (returnSession) {
      const currentWorkspace = workspaceRef.current;
      const target = currentWorkspace.openSessions.includes(returnSession)
        ? returnSession
        : currentWorkspace.recentSessions.find((sessionName) => (
            currentWorkspace.openSessions.includes(sessionName)
          ));
      if (target) {
        const nextWorkspace = visitWorkspaceSession(currentWorkspace, target);
        focusWorkspaceTabAfterNavigation.current = target;
        setWorkspace(nextWorkspace);
        finishSessionSwitch(target, nextWorkspace);
        return;
      }
    }
    returnToDashboard();
  }, [finishSessionSwitch, returnToDashboard]);

  const openRecents = useCallback(() => {
    const route = parseSessionRoute(currentLocation().path);
    const newRoute = parseNewSessionRoute(currentLocation().path);
    if ((!route && !newRoute) || route?.recentsOpen || newRoute?.recentsOpen) return;
    const currentState = (window.history.state || {}) as Record<string, unknown>;
    const path = route
      ? sessionPath(route.sessionName, true)
      : newSessionPath(true);
    pushLocation(
      { ...currentState, [RECENTS_ENTRY_KEY]: true },
      path,
      currentLocation().search,
    );
    syncLocation();
  }, [pushLocation, syncLocation]);

  const closeRecents = useCallback(() => {
    const route = parseSessionRoute(currentLocation().path);
    const newRoute = parseNewSessionRoute(currentLocation().path);
    if (!route?.recentsOpen && !newRoute?.recentsOpen) return;
    const state = window.history.state as Record<string, unknown> | null;
    if (state?.[RECENTS_ENTRY_KEY] === true) {
      pendingWorkspaceSnapshot.current = {
        openSessions: [...workspaceRef.current.openSessions],
        groups: workspaceRef.current.groups,
        parents: workspaceRef.current.parents,
        folds: workspaceRef.current.folds,
      };
      window.history.back();
      return;
    }
    replaceLocation(
      window.history.state,
      route ? sessionPath(route.sessionName) : newSessionPath(),
      currentLocation().search,
    );
    syncLocation();
  }, [replaceLocation, syncLocation]);

  const openSessionInNewWindow = useCallback((
    sessionName: string,
    mode: OpenTabInNewWindowMode,
    selectedSessions?: string[],
  ): OpenTabInNewWindowResult => {
    if (!workspaceRef.current.openSessions.includes(sessionName)) return "failed";
    const selected = new Set(selectedSessions || [sessionName]);
    const tabs = workspaceRef.current.openSessions.filter((name) => selected.has(name));
    if (tabs.length === 0) return "failed";
    const focusedSession = tabs.includes(sessionName) ? sessionName : tabs[0];
    const current = currentLocation();
    const savedWorkspaceId = savedWorkspaceIdFromSearch(current.search);
    if (mode === "move" && savedWorkspaceId) {
      const snapshot = currentWorkspaceActivitySnapshot();
      const earlierSavePending = (
        !snapshot
        || hydratedWorkspaceIdRef.current !== savedWorkspaceId
        || (
          workspaceActivityTimer.current !== null
          && stagedWorkspaceActivity.current?.workspaceId === savedWorkspaceId
        )
        || stagedWorkspaceActivity.current?.workspaceId === savedWorkspaceId
        || queuedWorkspaceActivities.current.some(
          (activity) => activity.workspaceId === savedWorkspaceId,
        )
        || workspaceActivityInFlight.current?.workspaceId === savedWorkspaceId
        || failedWorkspaceActivity.current?.workspaceId === savedWorkspaceId
        || !sameWorkspaceActivity(lastSavedWorkspaceActivity.current, snapshot)
      );
      if (earlierSavePending) {
        workspaceActivityCommit.current();
        return "workspace-sync-pending";
      }
    }
    const search = searchWithWorkspaceState(
      isolatedWorkspaceSearch(current.search, tabs), tabs, [],
      normalizeWorkspaceParents(workspaceRef.current.parents, tabs), workspaceRef.current.folds ?? [],
    );
    const destination = new URL(
      targetUrl(sessionPath(focusedSession), search),
      window.location.href,
    ).toString();

    let child: Window | null = null;
    try {
      child = window.open("about:blank", "_blank");
      if (!child) return "blocked";
      child.opener = null;
      child.location.replace(destination);
      return "opened";
    } catch {
      try {
        child?.close();
      } catch {
        // The source tab remains intact even if a partial popup cannot be closed.
      }
      return "failed";
    }
  }, [currentWorkspaceActivitySnapshot]);

  const splitSessionIntoNewWorkspace = useCallback((
    sessionName: string,
  ): OpenTabInNewWindowResult => (
    openSessionInNewWindow(sessionName, "copy", selectedWorkspaceTabs.length > 1 ? selectedWorkspaceTabs : undefined)
  ), [openSessionInNewWindow, selectedWorkspaceTabs]);

  const closeSessionTab = useCallback((sessionName: string, removeEverywhere = false) => {
    const live = knownSessionsRef.current.find((item) => item.name === sessionName);
    if (live) {
      void Promise.resolve(recordClosedSessionTab(live.name, live.id)).catch((error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 404) return;
        setHistorySaveError(`Tab closed, but its history could not be recorded: ${workspaceErrorMessage(error, "history is unavailable")}`);
      });
    }
    const route = parseSessionRoute(currentLocation().path);
    const currentWorkspace = workspaceRef.current;
    const nextSession = sessionAfterClose(currentWorkspace.openSessions, sessionName);
    if (route?.sessionName === sessionName && nextSession === null) {
      focusDashboardAfterSessionClose.current = true;
    }
    const closedWorkspace = removeEverywhere
      ? removeWorkspaceSession(currentWorkspace, sessionName)
      : closeWorkspaceSession(currentWorkspace, sessionName);
    if (route?.sessionName !== sessionName) {
      workspaceRef.current = closedWorkspace;
      setWorkspace(closedWorkspace);
      const current = currentLocation();
      replaceLocation(
        window.history.state,
        current.path,
        searchWithWorkspaceState(
          current.search,
          closedWorkspace.openSessions,
          closedWorkspace.groups,
          closedWorkspace.parents ?? {}, closedWorkspace.folds ?? [],
        ),
      );
      syncLocation();
      return;
    }

    if (nextSession) {
      const nextWorkspace = visitWorkspaceSession(closedWorkspace, nextSession);
      setWorkspace(nextWorkspace);
      finishSessionSwitch(nextSession, nextWorkspace);
    } else {
      workspaceRef.current = closedWorkspace;
      setWorkspace(closedWorkspace);
      navigateToDashboard(closedWorkspace);
    }
  }, [finishSessionSwitch, navigateToDashboard, replaceLocation, syncLocation]);

  const updatePendingForgets = useCallback((transform: (items: PendingForget[]) => PendingForget[]) => {
    const next = transform(pendingForgetsRef.current);
    pendingForgetsRef.current = next;
    setPendingForgets(next);
  }, []);

  const expireForgottenSession = useCallback((id: string) => {
    updatePendingForgets((items) => items.filter((item) => item.id !== id));
  }, [updatePendingForgets]);

  const forgetWorkspaceSession = useCallback(async (recovery: RecoverableSession) => {
    const current = currentLocation();
    const savedWorkspaceId = savedWorkspaceIdFromSearch(current.search);
    const workspaceKey = savedWorkspaceId ?? temporaryTerminalKeyRef.current;
    // Keep pending removals in the baseline so several quick forgets can be
    // undone in either order without losing their original relative positions.
    let before = workspaceRef.current;
    let paneLayouts = workspacePaneLayoutsRef.current;
    for (const pending of pendingForgetsRef.current) {
      if (pending.workspaceKey !== workspaceKey) continue;
      before = restoreForgottenWorkspaceSession(pending.name, pending.workspace, before);
      paneLayouts = restoreForgottenPaneLayouts(pending.name, pending.paneLayouts, paneLayouts, before.openSessions);
    }
    const snapshot = {
      recoveryId: recovery.id,
      workspaceKey,
      savedWorkspaceId,
      workspace: before,
      paneLayouts,
      separatorBefore: workspaceSeparators.beforeAnchors.includes(recovery.name),
      separatorAfter: workspaceSeparators.anchors.includes(recovery.name),
      callback: workspaceCallbackSessionsRef.current.includes(recovery.name),
      restoreActive: parseSessionRoute(current.path)?.sessionName === recovery.name,
    };
    const result = await forgetRecoverableSession(recovery.id);
    if (!appMounted.current) return;
    setRecoverableSessions((current) => {
      const next = current.filter((item) => item.id !== recovery.id);
      recoverableSessionsRef.current = next;
      return next;
    });
    closeSessionTab(recovery.name, true);
    if (!savedWorkspaceId && temporaryTerminalKeyRef.current === workspaceKey) {
      const callbacks = workspaceCallbackSessionsRef.current.filter((name) => name !== recovery.name);
      workspaceCallbackSessionsRef.current = callbacks;
      setWorkspaceCallbackSessions(callbacks);
      writeTemporaryCallbackSessions(workspaceKey, callbacks);
    }
    if (result) {
      updatePendingForgets((items) => [...items, {
        ...snapshot,
        id: result.undoToken,
        name: recovery.name,
        expiresAt: result.expiresAt,
        pathAfterForget: currentLocation().path,
      }]);
    }
    if (savedWorkspaceId) {
      void getWorkspace(savedWorkspaceId).then((saved) => {
        if (appMounted.current) receiveWorkspaceSnapshot.current(saved);
      }).catch(() => { /* The workspace stream will retry. */ });
    }
    void refreshGlobalCallbackSnapshot();
  }, [closeSessionTab, refreshGlobalCallbackSnapshot, updatePendingForgets,
    workspaceSeparators.anchors, workspaceSeparators.beforeAnchors]);

  const undoForgottenSession = useCallback(async (id: string) => {
    const pending = pendingForgetsRef.current.find((item) => item.id === id);
    if (!pending || pending.busy || Date.now() >= pending.expiresAt) return;
    updatePendingForgets((items) => items.map((item) => item.id === id
      ? { ...item, busy: true, error: null } : item));
    try {
      const result = await undoForgetRecoverableSession(pending.recoveryId, id);
      if (!appMounted.current) return;
      setRecoverableSessions((current) => {
        const next = [...current.filter((item) => item.id !== result.recovery.id), result.recovery];
        recoverableSessionsRef.current = next;
        return next;
      });
      for (const saved of result.workspaces) receiveWorkspaceSnapshot.current(saved);
      const current = currentLocation();
      const currentSavedId = savedWorkspaceIdFromSearch(current.search);
      const sameWorkspace = (currentSavedId ?? temporaryTerminalKeyRef.current) === pending.workspaceKey;
      if (sameWorkspace && !pending.savedWorkspaceId && !currentSavedId) {
        const restored = restoreForgottenWorkspaceSession(pending.name, pending.workspace, workspaceRef.current);
        workspaceRef.current = restored;
        setWorkspace(restored);
        const layouts = restoreForgottenPaneLayouts(pending.name, pending.paneLayouts, workspacePaneLayoutsRef.current, restored.openSessions);
        workspacePaneLayoutsRef.current = layouts;
        setWorkspacePaneLayouts(layouts);
        workspaceSeparators.restoreTemporary(pending.name, pending.separatorBefore, pending.separatorAfter);
        if (pending.callback) {
          const callbacks = [...new Set([...workspaceCallbackSessionsRef.current, pending.name])];
          workspaceCallbackSessionsRef.current = callbacks;
          setWorkspaceCallbackSessions(callbacks);
          writeTemporaryCallbackSessions(pending.workspaceKey, callbacks);
        }
        replaceLocation(window.history.state, current.path,
          searchWithWorkspaceState(current.search, restored.openSessions, restored.groups, restored.parents ?? {}, restored.folds ?? []));
        syncLocation();
      }
      if (sameWorkspace && pending.restoreActive && currentLocation().path === pending.pathAfterForget
        && workspaceRef.current.openSessions.includes(pending.name)) {
        switchSession(pending.name);
      }
      expireForgottenSession(id);
      setRecoveryRefreshKey((key) => key + 1);
      void refreshGlobalCallbackSnapshot();
    } catch (error) {
      if (!appMounted.current) return;
      updatePendingForgets((items) => items.map((item) => item.id === id
        ? { ...item, busy: false, error: workspaceErrorMessage(error, "Unable to undo Forget. Try again.") }
        : item));
    }
  }, [expireForgottenSession, refreshGlobalCallbackSnapshot, replaceLocation,
    switchSession, syncLocation, updatePendingForgets, workspaceSeparators.restoreTemporary]);

  const terminateOpenSession = useCallback(async (
    sessionName: string,
    sessionId: string,
    sessionCreated: number,
    serverStarted: number,
    serverPid: number,
  ) => {
    await terminateSession(
      sessionName,
      sessionId,
      sessionCreated,
      serverStarted,
      serverPid,
    );
    if (!appMounted.current) return;

    const currentNamedSession = knownSessionsRef.current.find(
      (session) => session.name === sessionName,
    );
    const stillRepresentsTerminatedSession = (
      !currentNamedSession
      || hasSessionIdentity(currentNamedSession, {
        id: sessionId,
        created: sessionCreated,
        serverStarted,
        serverPid,
      })
    );
    const terminatedIdentity: SessionIdentity = {
      id: sessionId,
      created: sessionCreated,
      serverStarted,
      serverPid,
    };
    terminatedSessionsRef.current.push(terminatedIdentity);
    const remainingSessions = knownSessionsRef.current.filter(
      (session) => !hasSessionIdentity(session, terminatedIdentity),
    );
    knownSessionsRef.current = remainingSessions;
    setKnownSessions(remainingSessions);
    setRenameWarnings((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Map(current);
      next.delete(sessionId);
      return next;
    });

    // A same-name session created after the kill owns the route and quick tab now.
    if (stillRepresentsTerminatedSession) {
      const route = parseSessionRoute(currentLocation().path);
      if (
        route?.sessionName === sessionName
        && sessionAfterClose(workspaceRef.current.openSessions, sessionName) === null
      ) focusDashboardAfterSessionClose.current = true;
      closeSessionTab(sessionName);
    }
  }, [closeSessionTab]);

  const preArchiveOpenSession = useCallback(async (target: Session) => {
    const recovery = await preArchiveSession(target);
    if (!appMounted.current) return;
    const identity: SessionIdentity = {
      id: target.id, created: target.created,
      serverStarted: target.serverStarted, serverPid: target.serverPid,
    };
    terminatedSessionsRef.current.push(identity);
    const remaining = knownSessionsRef.current.filter((session) => !hasSessionIdentity(session, identity));
    knownSessionsRef.current = remaining;
    setKnownSessions(remaining);
    setRecoverableSessions((current) => {
      const next = current.filter((item) => item.name !== target.name);
      if (!remaining.some((session) => session.name === target.name)) next.push(recovery);
      recoverableSessionsRef.current = next;
      return next;
    });
    setRecoveryRefreshKey((key) => key + 1);
  }, []);

  const requestBulkSessionAction = useCallback((action: BulkSessionAction, names: string[]) => {
    const selected = new Set(names);
    const active = parseSessionRoute(currentLocation().path)?.sessionName;
    const ordered = workspaceRef.current.openSessions.filter((name) => selected.has(name));
    // Close the active tab last to avoid navigating through tabs about to be removed.
    const targets = [...ordered.filter((name) => name !== active), ...ordered.filter((name) => name === active)]
      .map((name) => ({ name, session: knownSessionsRef.current.find((session) => session.name === name) }));
    const workspaceKey = savedWorkspaceIdFromSearch(currentLocation().search) || temporaryTerminalKeyRef.current;
    if (targets.length) setBulkSessionAction({ action, targets, workspaceKey });
  }, []);

  const requestBulkWorkspaceTransfer = useCallback((names: string[]) => {
    const selected = new Set(names);
    const ordered = workspaceRef.current.openSessions.filter((name) => selected.has(name));
    if (ordered.length === 0) return;
    const current = currentLocation();
    const savedWorkspaceId = savedWorkspaceIdFromSearch(current.search);
    const sourceWorkspaceId = savedWorkspaceId
      && hydratedWorkspaceIdRef.current === savedWorkspaceId
      ? savedWorkspaceId
      : null;
    setBulkWorkspaceTransfer({
      sessionNames: ordered,
      workspaceKey: sourceWorkspaceId || temporaryTerminalKeyRef.current,
      sourceWorkspaceId,
      sourceWorkspaceName: sourceWorkspaceId
        ? activeWorkspaceIdentityRef.current?.name ?? null
        : null,
    });
  }, []);

  const applyBulkSessionAction = async (target: BulkSessionTarget) => {
    if (bulkSessionAction?.action === "close") {
      const currentKey = savedWorkspaceIdFromSearch(currentLocation().search) || temporaryTerminalKeyRef.current;
      if (currentKey !== bulkSessionAction.workspaceKey) throw new Error("Workspace changed; reselect tabs in the intended workspace.");
      closeSessionTab(target.name);
    } else if (target.session) {
      const session = target.session;
      await terminateOpenSession(session.name, session.id, session.created, session.serverStarted, session.serverPid);
    } else {
      throw new Error("Session unavailable; refresh before trying to end it.");
    }
  };

  const clearRecents = useCallback(() => {
    setWorkspace(clearClosedWorkspaceHistory);
  }, []);

  const replaceKnownSessions = useCallback((sessions: Session[]) => {
    const reconciled = reconcileRenamedSessions(sessions, sessionRenames.current);
    if (reconciled !== sessions) {
      // Any old name for an ID renamed in this page proves the whole snapshot
      // predates that rename; accepting it could erase a newer reused-name ID.
      syncLocation();
      return;
    }

    const currentSessions = withoutTerminatedSessions(
      sessions,
      terminatedSessionsRef.current,
    );
    const recoverable = attachedRecoverableSessions(sessions, terminatedSessionsRef.current, recoverableSessionsRef.current);
    if (recoverable) setRecoverableSessions(recoverable);
    knownSessionsRef.current = currentSessions;
    setKnownSessions(currentSessions);
    syncLocation();
    setSessionInventoryLoaded(true);
  }, [syncLocation]);

  const refreshSessionInventory = useCallback(async () => {
    const sessions = await listSessions();
    if (!appMounted.current) return;
    const recoverable = attachedRecoverableSessions(sessions, terminatedSessionsRef.current, recoverableSessionsRef.current);
    if (recoverable) setRecoverableSessions(recoverable);
    const currentSessions = withoutTerminatedSessions(
      sessions,
      terminatedSessionsRef.current,
    );
    knownSessionsRef.current = currentSessions;
    setKnownSessions(currentSessions);
    setSessionInventoryLoaded(true);
  }, []);

  const recreateWorkspaceSession = useCallback(async (
    target: WorkspaceRecreateTarget,
  ) => {
    if (!target.recovery) {
      throw new Error("No saved directory for this tab; it cannot be recreated.");
    }
    setRecreatingSession(target.name);
    try {
      await recreateSession(target.recovery.id);
      // The shell returns under its original name, so the existing tab goes
      // live again as soon as the inventory refreshes.
      await refreshSessionInventory();
    } finally {
      if (appMounted.current) setRecreatingSession(null);
    }
  }, [refreshSessionInventory]);

  const captureSavedWorkspaceForFold = useCallback(async () => {
    const id = savedWorkspaceIdFromSearch(currentLocation().search);
    if (!id || hydratedWorkspaceIdRef.current !== id) throw new Error("Save and open this workspace before archiving or deleting a fold.");
    workspaceActivityCommit.current();
    while (workspaceActivityInFlight.current?.workspaceId === id
      || queuedWorkspaceActivities.current.some((snapshot) => snapshot.workspaceId === id)) {
      workspaceActivityFlush.current();
      await workspaceActivityCompletion.current;
      if (!appMounted.current || hydratedWorkspaceIdRef.current !== id
        || savedWorkspaceIdFromSearch(currentLocation().search) !== id) {
        throw new Error("Workspace changed; choose sessions in the intended workspace.");
      }
      workspaceActivityCommit.current();
    }
    const saved = canonicalWorkspace.current;
    if (failedWorkspaceActivity.current?.workspaceId === id || saved?.id !== id) {
      throw new Error("Recent changes have not finished saving. Retry after the workspace syncs.");
    }
    return saved;
  }, []);
  const getFoldWorkspace = useCallback(() => workspaceRef.current, []);
  const getFoldSessions = useCallback(() => knownSessionsRef.current, []);
  const receiveFoldWorkspace = useCallback((saved: SavedWorkspace) => receiveWorkspaceSnapshot.current(saved), []);
  const foldCloseDisabledReason = workspacePersistenceState === "unsaved"
    ? "Save this workspace before archiving or deleting a fold so recovery metadata is retained."
    : workspacePersistenceState !== "saved" ? "Wait for this workspace to finish syncing." : null;
  const foldActions = useWorkspaceFoldActions({
    workspaceId: hydratedWorkspaceId, disabledReason: foldCloseDisabledReason,
    getWorkspace: getFoldWorkspace, getSessions: getFoldSessions,
    captureSavedWorkspace: captureSavedWorkspaceForFold, onWorkspaceUpdated: receiveFoldWorkspace,
    refreshInventory: refreshSessionInventory,
  });

  useEffect(() => {
    if (!parsePaneLayoutRoute(location.path) && !parseNewSessionRoute(location.path)) return;
    // Pane leaves receive these snapshots rather than opening their own streams.
    return subscribeToSessionInventory({ onSessions: replaceKnownSessions });
  }, [location.path, replaceKnownSessions]);

  const updateKnownSession = useCallback((updatedSession: Session) => {
    if (terminatedSessionsRef.current.some(
      (identity) => hasSessionIdentity(updatedSession, identity),
    )) return;
    const nextSessions = knownSessionsRef.current.map((session) => (
      session.name === updatedSession.name ? updatedSession : session
    ));
    knownSessionsRef.current = nextSessions;
    setKnownSessions(nextSessions);
  }, []);

  const sessionWorkspacePinChanged = useCallback(async (
    sessionName: string,
    pinned: boolean,
    sessionRevision: number,
  ) => {
    const nextSessions = knownSessionsRef.current.map((session) => (
      session.name === sessionName
        ? { ...session, workspacePinned: pinned }
        : session
    ));
    knownSessionsRef.current = nextSessions;
    setKnownSessions(nextSessions);

    const workspaceId = savedWorkspaceIdFromSearch(currentLocation().search);
    if (workspaceId) await hydrateSavedWorkspace(workspaceId, false, sessionRevision);
  }, [hydrateSavedWorkspace]);

  const transferOpenSessionsToWorkspace = useCallback(async (
    sessionNames: string[],
    destinationWorkspaceId: string,
    operation: WorkspaceSessionTransferOperation,
    sessionRevision: number,
    destinationParent?: string | null,
  ) => {
    const requestedSessions = new Set(sessionNames);
    const orderedSessionNames = workspaceRef.current.openSessions.filter((name) => (
      requestedSessions.has(name)
    ));
    if (orderedSessionNames.length === 0) {
      throw new Error("Select at least one open session to move or copy.");
    }
    const current = currentLocation();
    const locationWorkspaceId = savedWorkspaceIdFromSearch(current.search);
    const sourceWorkspaceId = (
      locationWorkspaceId
      && hydratedWorkspaceIdRef.current === locationWorkspaceId
    ) ? locationWorkspaceId : null;

    // Flush the newest source layout first. The transfer then advances the
    // document revision so any older in-flight browser save cannot undo it.
    if (sourceWorkspaceId) {
      workspaceActivityCommit.current();
      if (destinationParent !== undefined) {
        // Placement reads the saved source tree. Drain pending writes before
        // transferring so a freshly attached child cannot arrive as a sibling.
        while (workspaceActivityInFlight.current?.workspaceId === sourceWorkspaceId
          || queuedWorkspaceActivities.current.some((snapshot) => snapshot.workspaceId === sourceWorkspaceId)) {
          workspaceActivityFlush.current();
          await workspaceActivityCompletion.current;
          if (!appMounted.current || hydratedWorkspaceIdRef.current !== sourceWorkspaceId
            || savedWorkspaceIdFromSearch(currentLocation().search) !== sourceWorkspaceId) {
            throw new Error("Workspace changed; choose a session in the intended workspace.");
          }
          workspaceActivityCommit.current();
        }
        const savedSource = canonicalWorkspace.current;
        if (failedWorkspaceActivity.current?.workspaceId === sourceWorkspaceId
          || savedSource?.id !== sourceWorkspaceId
          || orderedSessionNames.some((name) => !savedSource.tabs.includes(name))
          || !sameWorkspaceParents(
            normalizeWorkspaceParents(savedSource.parents, orderedSessionNames),
            normalizeWorkspaceParents(workspaceRef.current.parents, orderedSessionNames),
          )) {
          throw new Error("Recent workspace changes have not finished saving. Retry after the workspace syncs.");
        }
      }
      workspaceActivitySuppressedFor.current = sourceWorkspaceId;
    }
    const sourceParents = normalizeWorkspaceParents(
      workspaceRef.current.parents, orderedSessionNames,
    );
    const sourceParentsArgs: [] | [WorkspaceSessionParents] = sourceWorkspaceId
      || Object.keys(sourceParents).length === 0 ? [] : [sourceParents];
    const transferArgs: [sourceParents?: WorkspaceSessionParents, destinationParent?: string | null] = destinationParent === undefined
      ? sourceParentsArgs : [sourceParentsArgs[0], destinationParent];
    try {
      let result: WorkspaceSessionsTransferResult;
      if (orderedSessionNames.length === 1 && destinationParent === undefined) {
        const single = await transferSessionToWorkspace(
          orderedSessionNames[0],
          sourceWorkspaceId,
          destinationWorkspaceId,
          operation,
          sessionRevision,
          ...sourceParentsArgs,
        );
        result = {
          sessions: [single.session],
          operation: single.operation,
          destinationAlreadyContained: single.destinationAlreadyContained
            ? [single.session]
            : [],
          destinationAdded: single.destinationAdded ? [single.session] : [],
          sourceRemoved: single.sourceRemoved ? [single.session] : [],
          sourceWorkspace: single.sourceWorkspace,
          destinationWorkspace: single.destinationWorkspace,
          sessionRevision: single.sessionRevision,
        };
      } else {
        result = await transferSessionsToWorkspace(
          orderedSessionNames,
          sourceWorkspaceId,
          destinationWorkspaceId,
          operation,
          sessionRevision,
          ...transferArgs,
        );
      }
      if (!appMounted.current) return result;

      if (sourceWorkspaceId) {
        workspaceSessionRevision.current = {
          workspaceId: sourceWorkspaceId,
          value: result.sessionRevision,
        };
        if (operation === "move") {
          if (workspaceActivityTimer.current !== null) {
            window.clearTimeout(workspaceActivityTimer.current);
            workspaceActivityTimer.current = null;
          }
          if (stagedWorkspaceActivity.current?.workspaceId === sourceWorkspaceId) {
            stagedWorkspaceActivity.current = null;
          }
          queuedWorkspaceActivities.current = queuedWorkspaceActivities.current.filter(
            (snapshot) => snapshot.workspaceId !== sourceWorkspaceId,
          );
          if (failedWorkspaceActivity.current?.workspaceId === sourceWorkspaceId) {
            failedWorkspaceActivity.current = null;
          }
          if (lastSavedWorkspaceActivity.current?.workspaceId === sourceWorkspaceId) {
            lastSavedWorkspaceActivity.current = null;
          }

          const savedSource = result.sourceWorkspace;
          if (savedSource) {
            workspaceHydrationRequest.current += 1;
            workspaceHydrationInFlight.current = null;
            const currentSessions = knownSessionsRef.current;
            const targetSession = liveWorkspaceSession(savedSource, currentSessions);
            const restoredWorkspace = restoreWorkspaceTabs(
              createSessionWorkspace(),
              savedSource.activeSession ?? targetSession ?? undefined,
              savedSource.tabs,
              savedSource.groups ?? [],
              savedSource.parents ?? {}, savedSource.folds ?? [],
            );
            workspaceRef.current = restoredWorkspace;
            setWorkspace(restoredWorkspace);
            const sourceCallbacks = normalizeCallbackSessions(savedSource.callbackSessions);
            workspaceCallbackSessionsRef.current = sourceCallbacks;
            setWorkspaceCallbackSessions(sourceCallbacks);
            recordWorkspaceGroupsSupport(Array.isArray(savedSource.groups));
            workspaceSessionRevision.current = {
              workspaceId: sourceWorkspaceId,
              value: result.sessionRevision,
            };
            // The transfer already persisted this tree and its new version.
            canonicalWorkspace.current = savedSource;
            lastSavedWorkspaceActivity.current = {
              workspaceId: sourceWorkspaceId,
              tabs: savedSource.tabs,
              groups: savedSource.groups ?? [],
              parents: savedSource.parents,
              folds: savedSource.folds,
              activeSession: targetSession ?? savedSource.activeSession,
              sessionRevision: result.sessionRevision,
              expectedUpdatedAt: savedSource.updatedAt,
            };
            setWorkspaceIdentity(savedSource);
            setHydratedWorkspaceBinding(sourceWorkspaceId);

            const latest = currentLocation();
            const route = parseSessionRoute(latest.path);
            const path = route
              ? targetSession
                ? sessionPath(targetSession)
                : "/"
              : latest.path;
            const search = searchWithSavedWorkspaceId(
              searchWithWorkspaceState(
                latest.search,
                savedSource.tabs,
                savedSource.groups ?? [],
                savedSource.parents ?? {}, savedSource.folds ?? [],
              ),
              sourceWorkspaceId,
            );
            const liveTarget = targetSession
              ? currentSessions.find((item) => item.name === targetSession)
              : undefined;
            replaceLocation(
              window.history.state,
              path,
              search,
              liveTarget ? [{ name: liveTarget.name, sessionId: liveTarget.id }] : [],
            );
            setLocation({ path, search });
          }
          setSelectedWorkspaceTabs([]);
        } else {
          const rebaseSnapshot = (snapshot: WorkspaceActivitySnapshot | null) => (
            snapshot?.workspaceId === sourceWorkspaceId
              ? { ...snapshot, sessionRevision: result.sessionRevision }
              : snapshot
          );
          stagedWorkspaceActivity.current = rebaseSnapshot(
            stagedWorkspaceActivity.current,
          );
          queuedWorkspaceActivities.current = queuedWorkspaceActivities.current.map(
            (snapshot) => rebaseSnapshot(snapshot) as WorkspaceActivitySnapshot,
          );
          failedWorkspaceActivity.current = rebaseSnapshot(
            failedWorkspaceActivity.current,
          );
          lastSavedWorkspaceActivity.current = rebaseSnapshot(
            lastSavedWorkspaceActivity.current,
          );
        }
      } else if (operation === "move") {
        const activeSessionName = parseSessionRoute(currentLocation().path)?.sessionName;
        const closeOrder = [
          ...orderedSessionNames.filter((name) => name !== activeSessionName),
          ...orderedSessionNames.filter((name) => name === activeSessionName),
        ];
        closeOrder.forEach((sessionName) => closeSessionTab(sessionName));
        setSelectedWorkspaceTabs([]);
      }
      return result;
    } finally {
      if (workspaceActivitySuppressedFor.current === sourceWorkspaceId) {
        workspaceActivitySuppressedFor.current = null;
      }
    }
  }, [
    closeSessionTab,
    recordWorkspaceGroupsSupport,
    replaceLocation,
    setHydratedWorkspaceBinding,
    setWorkspaceIdentity,
  ]);

  const renameOpenSession = useCallback((
    previousName: string,
    nextName: string,
    sessionId: string,
    warnings: readonly string[] = [],
  ) => {
    if (!previousName || !nextName || !sessionId || previousName === nextName) return;
    const previousLiveSession = knownSessionsRef.current.find(
      (session) => session.name === previousName,
    );
    recordSessionRename(
      sessionRenames.current,
      previousName,
      nextName,
      sessionId,
    );
    setRenameWarnings((current) => {
      const previousWarning = current.get(sessionId);
      const messages = [...new Set([
        ...(previousWarning?.messages || []),
        ...warnings,
      ])];
      if (messages.length === 0) return current;
      const next = new Map(current);
      next.set(sessionId, {
        sessionId,
        sessionName: nextName,
        messages,
      });
      return next;
    });

    const previousNameStillBelongsToSession = (
      !previousLiveSession || previousLiveSession.id === sessionId
    );

    const nextWorkspace = previousNameStillBelongsToSession
      ? renameWorkspaceSession(workspaceRef.current, previousName, nextName)
      : workspaceRef.current;
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    if (previousNameStillBelongsToSession) {
      renameSessionNavigationHistory(previousName, nextName);
      const renamedCallbacks = normalizeCallbackSessions(
        workspaceCallbackSessionsRef.current.map((item) => (
          item === previousName ? nextName : item
        )),
      );
      workspaceCallbackSessionsRef.current = renamedCallbacks;
      setWorkspaceCallbackSessions(renamedCallbacks);
      if (!savedWorkspaceIdFromSearch(currentLocation().search)) {
        writeTemporaryCallbackSessions(
          temporaryTerminalKeyRef.current,
          renamedCallbacks,
        );
      }
    }
    if (previousNameStillBelongsToSession) {
      const renamedPaneLayouts = renameWorkspacePaneSession(
        workspacePaneLayoutsRef.current,
        previousName,
        nextName,
      );
      workspacePaneLayoutsRef.current = renamedPaneLayouts;
      setWorkspacePaneLayouts(renamedPaneLayouts);
    }
    const nextKnownSessions = knownSessionsRef.current.map((session) => (
      session.id === sessionId && session.name === previousName
        ? { ...session, name: nextName }
        : session
    ));
    knownSessionsRef.current = nextKnownSessions;
    setKnownSessions(nextKnownSessions);

    if (previousNameStillBelongsToSession && pendingWorkspaceSnapshot.current) {
      const renamedPending = renameWorkspaceSession(
        { ...pendingWorkspaceSnapshot.current, recentSessions: [] },
        previousName,
        nextName,
      );
      pendingWorkspaceSnapshot.current = {
        openSessions: renamedPending.openSessions,
        groups: renamedPending.groups,
        parents: renamedPending.parents,
        folds: renamedPending.folds,
      };
    }
    if (
      previousNameStillBelongsToSession
      && pendingRecentsNavigation.current?.sessionName === previousName
    ) {
      pendingRecentsNavigation.current = {
        ...pendingRecentsNavigation.current,
        sessionName: nextName,
      };
    }

    const currentLocationBeforeRename = currentLocation();
    const currentRouteBeforeRename = parseSessionRoute(
      currentLocationBeforeRename.path,
    );
    const current = canonicalizeRenamedLocation(
      currentLocationBeforeRename,
      sessionRenames.current,
      knownSessionsRef.current,
      readSessionHistoryBindings(
        window.history.state,
        currentLocationBeforeRename,
      ),
      previousNameStillBelongsToSession
        && currentRouteBeforeRename?.sessionName === previousName
        ? sessionId
        : undefined,
    );
    const nextSearch = searchWithWorkspaceState(
      current.search,
      nextWorkspace.openSessions,
      nextWorkspace.groups,
      nextWorkspace.parents ?? {}, nextWorkspace.folds ?? [],
    );
    replaceLocation(
      window.history.state,
      current.path,
      nextSearch,
      [{ name: nextName, sessionId }],
    );
    syncLocation();
  }, [renameSessionNavigationHistory, replaceLocation, syncLocation]);

  const dismissRenameWarning = useCallback((sessionId: string) => {
    setRenameWarnings((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Map(current);
      next.delete(sessionId);
      return next;
    });
  }, []);

  const savedWorkspaceDeleted = useCallback((workspaceId: string) => {
    if (savedWorkspaceIdFromSearch(currentLocation().search) !== workspaceId) return;
    detachSavedWorkspace(
      "Saved workspace deleted. Its tabs remain open here as an unsaved workspace.",
    );
  }, [detachSavedWorkspace]);

  const savedWorkspaceUpdated = useCallback((savedWorkspace: SavedWorkspace) => {
    if (savedWorkspaceIdFromSearch(currentLocation().search) !== savedWorkspace.id) return;
    const callbacks = normalizeCallbackSessions(savedWorkspace.callbackSessions);
    workspaceCallbackSessionsRef.current = callbacks;
    setWorkspaceCallbackSessions(callbacks);
    setWorkspaceIdentity(savedWorkspace);
  }, [setWorkspaceIdentity]);

  const retryWorkspaceSync = useCallback(() => {
    const workspaceId = savedWorkspaceIdFromSearch(currentLocation().search);
    if (
      workspaceSyncProblem?.kind === "save"
      && failedWorkspaceActivity.current
      && workspaceId === failedWorkspaceActivity.current.workspaceId
      && hydratedWorkspaceIdRef.current === workspaceId
    ) {
      const failedActivity = failedWorkspaceActivity.current;
      workspaceActivityCommit.current();
      const pendingActivityWillSupersedeFailure = (
        workspaceActivityInFlight.current?.workspaceId === workspaceId
        || queuedWorkspaceActivities.current.some((activity) => (
          activity.workspaceId === workspaceId
        ))
      );
      if (!pendingActivityWillSupersedeFailure) {
        queuedWorkspaceActivities.current.push(failedActivity);
      }
      workspaceActivityFlush.current();
      return;
    }
    if (!workspaceId) {
      setWorkspaceSyncProblem(null);
      return;
    }
    if (workspaceSyncProblem?.kind === "load") {
      void hydrateSavedWorkspace(workspaceId);
    }
  }, [hydrateSavedWorkspace, workspaceSyncProblem?.kind]);

  const openSnippets = () => {
    const current = currentLocation();
    const dashboardSearch = searchWithWorkspaceState(
      current.search,
      workspace.openSessions,
      workspace.groups,
      workspace.parents ?? {}, workspace.folds ?? [],
    );
    replaceLocation(
      window.history.state,
      current.path,
      dashboardSearch,
    );
    pushLocation(
      { [SNIPPETS_FROM_DASHBOARD_KEY]: true },
      "/snippets",
      searchWithSavedWorkspaceId(
        searchWithWorkspaceState("", workspace.openSessions, workspace.groups, workspace.parents ?? {}, workspace.folds ?? []),
        savedWorkspaceIdFromSearch(current.search),
      ),
    );
    syncLocation();
  };

  const returnFromSnippets = () => {
    const state = window.history.state as Record<string, unknown> | null;
    if (state?.[SNIPPETS_FROM_DASHBOARD_KEY] === true) {
      pendingWorkspaceSnapshot.current = {
        openSessions: [...workspace.openSessions],
        groups: workspace.groups,
        parents: workspace.parents,
        folds: workspace.folds,
      };
      window.history.back();
      return;
    }
    replaceLocation(
      {},
      "/",
      searchWithSavedWorkspaceId(
        searchWithWorkspaceState("", workspace.openSessions, workspace.groups, workspace.parents ?? {}, workspace.folds ?? []),
        savedWorkspaceIdFromSearch(currentLocation().search),
      ),
    );
    syncLocation();
  };

  const tabSearchActiveSession = activeRoute?.sessionName
    ?? (paneLayoutRoute
      ? workspacePaneLayouts
          .find((layout) => layout.id === paneLayoutRoute.layoutId)
          ? workspacePaneSessions(
              workspacePaneLayouts.find(
                (layout) => layout.id === paneLayoutRoute.layoutId,
              )!,
            )[0] ?? null
          : null
      : null)
    ?? (newSessionRoute
      ? null
      : workspace.recentSessions.find((sessionName) => (
        workspace.openSessions.includes(sessionName)
      )) ?? null);
  const selectedWorkspaceTabSet = new Set(selectedWorkspaceTabs);
  const orderedSelectedWorkspaceTabs = workspace.openSessions.filter((name) => (
    selectedWorkspaceTabSet.has(name)
  ));
  const selectedWorkspacePinnedTabs = orderedSelectedWorkspaceTabs.filter((name) => (
    knownSessions.some((session) => session.name === name && session.workspacePinned)
  ));
  const workspaceSyncNoticeDismissed = (
    workspaceSyncProblem !== null
    && dismissedWorkspaceSyncProblem === workspaceSyncProblem
  );

  const dismissWorkspaceSyncNotice = () => {
    if (!workspaceSyncProblem) return;
    if (workspaceSyncProblem.kind === "load" || workspaceSyncProblem.kind === "save") {
      setDismissedWorkspaceSyncProblem(workspaceSyncProblem);
      return;
    }
    setWorkspaceSyncProblem(null);
  };

  const callbackNotifications = useCallbackNotifications({
    sessions: knownSessions,
    sessionsLoaded: sessionInventoryLoaded,
    snapshot: globalCallbackSnapshot,
    callbacksLoaded,
    workspaceSessionNames: locationWorkspaceId && hydratedWorkspaceId !== locationWorkspaceId
      ? [] : workspace.openSessions,
    workspaceCallbackSessions: locationWorkspaceId && hydratedWorkspaceId !== locationWorkspaceId
      ? [] : workspaceCallbackSessions,
    workspaceName,
    workspaceKey: locationWorkspaceId ?? temporaryTerminalKey,
    workspaceId: locationWorkspaceId,
  });

  const withWorkspaceSyncNotice = (content: ReactNode) => (
    <>
      <CallbackNotifications items={callbackNotifications.notifications} onDismiss={callbackNotifications.dismiss}
        onExpire={callbackNotifications.expire} onMuteSession={callbackNotifications.muteSession} />
      <ForgetUndoNotifications items={pendingForgets} onUndo={undoForgottenSession} onExpire={expireForgottenSession} />
      {foldActions.confirmation}
      {bulkSessionAction && <BulkSessionActionsDialog
        action={bulkSessionAction.action} targets={bulkSessionAction.targets}
        onApply={applyBulkSessionAction} onClose={() => setBulkSessionAction(null)}
      />}
      {bulkWorkspaceTransfer && (
        <SessionWorkspaceTransferDialog
          sessionNames={bulkWorkspaceTransfer.sessionNames}
          sourceWorkspaceId={bulkWorkspaceTransfer.sourceWorkspaceId}
          sourceWorkspaceName={bulkWorkspaceTransfer.sourceWorkspaceName}
          sourceWorkspace={workspace}
          sessions={knownSessions}
          workspacePinnedSessions={knownSessions.filter((session) => session.workspacePinned).map((session) => session.name)}
          onReparentSession={(name, parent) => {
            const currentKey = savedWorkspaceIdFromSearch(currentLocation().search) || temporaryTerminalKeyRef.current;
            if (currentKey !== bulkWorkspaceTransfer.workspaceKey) {
              throw new Error("Workspace changed; choose a session in the intended workspace.");
            }
            reparentSessionTab(name, parent);
          }}
          onRenameSession={async (session, name) => {
            const currentSession = knownSessionsRef.current.find((item) => item.name === session.name);
            if (!currentSession || !hasSessionIdentity(currentSession, session)) {
              throw new Error("This tmux session is no longer available. Reopen Move / Nest to try again.");
            }
            const result = await renameSession(session.name, name);
            handoffRenamedSessionDraft(session.name, result.session, session.id);
            renameOpenSession(session.name, result.session, session.id, result.warnings);
          }}
          onUpdateSessionTitle={async (session, title) => {
            const currentSession = knownSessionsRef.current.find((item) => item.name === session.name);
            if (!currentSession || !hasSessionIdentity(currentSession, session)) {
              throw new Error("This tmux session is no longer available. Reopen Move / Nest to try again.");
            }
            const customTitle = await updateSessionTitle(session.name, title);
            const latestSession = knownSessionsRef.current.find((item) => (
              item.name === session.name && hasSessionIdentity(item, session)
            ));
            if (latestSession) updateKnownSession({ ...latestSession, customTitle });
          }}
          onClose={() => setBulkWorkspaceTransfer(null)}
          onTransfer={async (sessionNames, destinationId, operation, revision, parent) => {
            const current = currentLocation();
            const savedWorkspaceId = savedWorkspaceIdFromSearch(current.search);
            const currentSourceId = savedWorkspaceId
              && hydratedWorkspaceIdRef.current === savedWorkspaceId
              ? savedWorkspaceId
              : null;
            const currentWorkspaceKey = currentSourceId
              || temporaryTerminalKeyRef.current;
            if (currentWorkspaceKey !== bulkWorkspaceTransfer.workspaceKey) {
              throw new Error(
                "Workspace changed; reselect sessions in the intended workspace.",
              );
            }
            return transferOpenSessionsToWorkspace(
              sessionNames,
              destinationId,
              operation,
              revision,
              ...(parent === undefined ? [] : [parent] as const),
            );
          }}
        />
      )}
      {historySaveError && <aside className="workspace-sync-notice" role="alert">
        <p>{historySaveError}</p><button type="button" onClick={() => setHistorySaveError(null)}>Dismiss</button>
      </aside>}
      {workspaceSyncProblem && !workspaceSyncNoticeDismissed && (
        <aside
          className={activeRoute
            ? "workspace-sync-notice workspace-sync-notice--console"
            : "workspace-sync-notice"}
          role="alert"
        >
          <div>
            <strong>
              {workspaceSyncProblem.kind === "load"
                ? "Saved workspace unavailable"
                : workspaceSyncProblem.kind === "save"
                  ? "Workspace changes are not saved"
                  : workspaceSyncProblem.kind === "create"
                    ? "Workspace saved separately"
                    : "Workspace is now unsaved"}
            </strong>
            <p>{workspaceSyncProblem.message}</p>
          </div>
          <div className="workspace-sync-notice-actions">
            {(workspaceSyncProblem.kind === "load"
              || workspaceSyncProblem.kind === "save") && (
              <button type="button" onClick={retryWorkspaceSync}>Retry</button>
            )}
            <button type="button" onClick={dismissWorkspaceSyncNotice}>
              {workspaceSyncProblem.kind === "load" || workspaceSyncProblem.kind === "save"
                ? "Hide details"
                : "Dismiss"}
            </button>
          </div>
        </aside>
      )}
      {workspaceSyncProblem && workspaceSyncNoticeDismissed && (
        <aside
          className={activeRoute
            ? "workspace-sync-notice workspace-sync-notice--compact workspace-sync-notice--console"
            : "workspace-sync-notice workspace-sync-notice--compact"}
          aria-label="Workspace sync recovery"
          aria-live="polite"
        >
          <div>
            <strong>Workspace sync issue</strong>
          </div>
          <div className="workspace-sync-notice-actions">
            <button type="button" onClick={retryWorkspaceSync}>Retry</button>
            <button
              type="button"
              aria-label="Show workspace sync details"
              onClick={() => setDismissedWorkspaceSyncProblem(null)}
            >
              Details
            </button>
          </div>
        </aside>
      )}
      {recreateDialogOpen && (
        <WorkspaceRecreateDialog
          targets={workspaceRecoveryTargets}
          workspaceName={workspaceName}
          onRecreate={recreateWorkspaceSession}
          onClose={() => setRecreateDialogOpen(false)}
        />
      )}
      {tabSearchOpen && (activeRoute || newSessionRoute || paneLayoutRoute) && (
        <WorkspaceTabSearchDialog
          key={locationWorkspaceId ?? temporaryTerminalKey}
          workspaceKey={locationWorkspaceId ? `workspace:${locationWorkspaceId}` : temporaryTerminalKey}
          floating={tabSearchPresentation.floating}
          onFloatingChange={setTabSearchFloating}
          focusRequest={tabSearchPresentation.focusRequest}
          activeSession={tabSearchActiveSession}
          openSessions={workspace.openSessions}
          groups={workspace.groups}
          sessionParents={workspace.parents}
          sessions={knownSessions}
          onSelect={switchSession}
          onClose={closeTabSearch}
          sessionHistoryBack={sessionNavigationHistory.previousSession}
          sessionHistoryForward={sessionNavigationHistory.nextSession}
          onNavigateSessionHistory={navigateSessionHistory}
        />
      )}
      {content}
    </>
  );

  const dashboardWindowHref = targetUrl(
    "/",
    searchWithWorkspaceState(
      location.search,
      workspace.openSessions,
      workspace.groups,
      workspace.parents ?? {}, workspace.folds ?? [],
    ),
  );

  const renderCallbackList = (currentSession: string, dashboard = false) => (
    <WorkspaceCallbackList
      sessionName={currentSession}
      activeSessionName={dashboard ? null : currentSession}
      workspaceId={hydratedWorkspaceId === locationWorkspaceId ? locationWorkspaceId : null}
      workspaceName={workspaceName}
      temporaryKey={temporaryTerminalKey}
      sessions={knownSessions}
      workspaceSessionNames={dashboard && !locationWorkspaceId ? undefined : workspace.openSessions}
      callbackSessions={workspaceCallbackSessions}
      onChange={updateWorkspaceCallbackSessions}
      globalCallbackSnapshot={globalCallbackSnapshot}
      onGlobalChange={updateGlobalCallbackSessions}
      onSaveGroup={saveCustomCallbackGroup}
      onDeleteGroup={deleteCustomCallbackGroup}
      globalCallbackBusy={globalCallbackBusy}
      onGlobalRefresh={() => { void refreshGlobalCallbackSnapshot(); }}
      onReviewSession={reviewCallbackSession}
      onSetSessionHold={updateCallbackSessionHold}
      onReviewMessage={reviewAgentCallbackMessage}
      onSelectSession={dashboard ? openSession : switchSession}
      notificationScope={callbackNotifications.scope}
      onNotificationScopeChange={callbackNotifications.setScope}
      workspaceNotificationScope={callbackNotifications.workspaceScope}
      onWorkspaceNotificationScopeChange={callbackNotifications.setWorkspaceScope}
      notificationMutedSessions={callbackNotifications.mutedSessions}
      onNotificationSessionUnmute={callbackNotifications.unmuteSession}
    />
  );

  if (paneLayoutRoute) {
    const paneLayout = workspacePaneLayouts.find(
      (layout) => layout.id === paneLayoutRoute.layoutId,
    );
    if (!paneLayout) {
      return withWorkspaceSyncNotice(
        <main className="workspace-pane-loading">
          <p>{workspacePersistenceState === "loading"
            ? "Opening saved pane view..."
            : "This pane view is no longer available."}</p>
          <button type="button" onClick={exitWorkspacePaneView}>Return to session</button>
        </main>,
      );
    }
    const paneSessionNames = workspacePaneSessions(paneLayout);
    const widgetSessionName = paneSessionNames[0]
      ?? workspace.recentSessions.find((sessionName) => (
        workspace.openSessions.includes(sessionName)
      ));
    const paneHeaderWidgets = widgetSessionName ? (
      <div className="workspace-header-widgets">
        <ScopedStickyNotes
          sessionName={widgetSessionName}
          workspaceId={hydratedWorkspaceId === locationWorkspaceId
            ? locationWorkspaceId
            : null}
          workspaceName={workspaceName}
        />
        <WorkspaceTimer
          sessionName={widgetSessionName}
          workspaceId={hydratedWorkspaceId === locationWorkspaceId
            ? locationWorkspaceId
            : null}
          workspaceKey={temporaryTerminalKey}
          workspaceName={workspaceName}
          sessionIdentity={timerSessionIdentity(
            knownSessions.find((session) => session.name === widgetSessionName),
            widgetSessionName,
          )}
        />
        <HostPulse
          sessionName={widgetSessionName}
          workspaceId={hydratedWorkspaceId === locationWorkspaceId
            ? locationWorkspaceId
            : null}
          workspaceName={workspaceName}
        />
        <WorkspaceCallbackList
          sessionName={widgetSessionName}
          activeSessionName={null}
          workspaceId={hydratedWorkspaceId === locationWorkspaceId
            ? locationWorkspaceId
            : null}
          workspaceName={workspaceName}
          temporaryKey={temporaryTerminalKey}
          sessions={knownSessions}
          workspaceSessionNames={workspace.openSessions}
          callbackSessions={workspaceCallbackSessions}
          onChange={updateWorkspaceCallbackSessions}
          globalCallbackSnapshot={globalCallbackSnapshot}
          onGlobalChange={updateGlobalCallbackSessions}
          onSaveGroup={saveCustomCallbackGroup}
          onDeleteGroup={deleteCustomCallbackGroup}
          globalCallbackBusy={globalCallbackBusy}
          onGlobalRefresh={() => { void refreshGlobalCallbackSnapshot(); }}
          onReviewSession={reviewCallbackSession}
          onSetSessionHold={updateCallbackSessionHold}
          onReviewMessage={reviewAgentCallbackMessage}
          onSelectSession={switchSession}
          notificationScope={callbackNotifications.scope}
          onNotificationScopeChange={callbackNotifications.setScope}
          workspaceNotificationScope={callbackNotifications.workspaceScope}
          onWorkspaceNotificationScopeChange={callbackNotifications.setWorkspaceScope}
          notificationMutedSessions={callbackNotifications.mutedSessions}
          onNotificationSessionUnmute={callbackNotifications.unmuteSession}
        />
      </div>
    ) : <div className="workspace-header-widgets">{renderCallbackList("")}</div>;
    const paneLinks = widgetSessionName ? (
      <WorkspaceQuickLinks
        sessionName={widgetSessionName}
        workspaceId={hydratedWorkspaceId === locationWorkspaceId
          ? locationWorkspaceId
          : null}
        workspaceName={workspaceName}
      />
    ) : undefined;
    const paneNavigation = (
      <SessionWorkspaceNavigation
        activeSession={null}
        separators={workspaceSeparators.anchors}
        separatorsBefore={workspaceSeparators.beforeAnchors}
        separatorsBusy={workspaceSeparators.busy}
        separatorsError={workspaceSeparators.error}
        onChangeSeparator={workspaceSeparators.change}
        onCrossSeparator={workspaceSeparators.cross}
        openSessions={workspace.openSessions}
        recentSessions={workspace.recentSessions}
        groups={workspace.groups}
        sessionParents={workspace.parents}
        folds={workspace.folds}
        onFoldTabs={foldSessionTabs}
        onUnfoldTabs={unfoldSessionTabs}
        onFoldAndCloseTabs={foldActions.foldAndClose}
        onDeleteFold={foldActions.deleteFold}
        foldCloseDisabledReason={foldCloseDisabledReason}
        onRecoverFoldSession={foldActions.recover}
        sessions={knownSessions}
        uncheckedReadySessions={uncheckedReadySessions}
        onMarkSessionUnread={markSessionUnread}
        recentsOpen={false}
        tabsVisible={consoleBars.sessionTabs}
        tabActionsVisible={desktopTabActionsVisible}
        orientation={desktopTabOrientation}
        desktopTabRailWidth={desktopTabRailWidth}
        onDesktopTabRailWidthChange={setDesktopTabRailWidth}
        onSelect={switchSession}
        onMoveTab={moveSessionTab}
        onMoveTabs={moveSessionTabs}
        onReparentSession={reparentSessionTab}
        onTabSelectionChange={setSelectedWorkspaceTabs}
        onTransferSelectedSessions={requestBulkWorkspaceTransfer}
        onBulkSessionAction={requestBulkSessionAction}
        onSortTabsByWorkingState={sortSessionTabsByWorkingState}
        onToggleTabActions={() => setDesktopTabActionsVisible(
          !desktopTabActionsVisible,
        )}
        onSaveTabGroup={saveTabGroup}
        onAddTabsToGroup={addTabsToGroup}
        onDeleteTabGroup={deleteTabGroup}
        onToggleTabGroup={toggleTabGroup}
        onMoveTabGroup={moveTabGroup}
        onOpenTabInNewWindow={openSessionInNewWindow}
        onCloseTab={closeSessionTab}
        onOpenRecents={openRecents}
        sessionHistoryBack={sessionNavigationHistory.previousSession}
        sessionHistoryForward={sessionNavigationHistory.nextSession}
        onNavigateSessionHistory={navigateSessionHistory}
        onCloseRecents={closeRecents}
        onClearRecents={clearRecents}
        onOpenDashboard={returnToDashboard}
        dashboardWindowHref={dashboardWindowHref}
        onNewSession={openNewSession}
        onAddSession={addSessionToWorkspace}
        onQuickNewSession={createQuickSession}
        onToggleCallbackSession={widgetSessionName
          ? () => toggleWorkspaceCallbackSession(widgetSessionName)
          : undefined}
        quickNewSessionBusy={quickSessionBusy}
        quickNewSessionError={quickSessionError}
        onDismissQuickNewSessionError={() => setQuickSessionError(null)}
        onOpenTabSearch={openTabSearch}
            missingSessionCount={workspaceRecoveryTargets.length}
            onRecreateAllMissing={openRecreateDialog}
            recoverableSessions={recoverableSessions}
            onRecreateSession={(name) => recreateWorkspaceSession({
              name,
              recovery: recoveryByName.get(name),
            })}
        paneLayouts={workspacePaneLayouts}
        activePaneLayoutId={paneLayout.id}
        paneLayoutsBusy={workspacePaneLayoutsBusy}
        onSelectPaneLayout={selectWorkspacePaneLayout}
        onCreatePaneLayout={createWorkspacePaneView}
        workspacePersistenceState={workspacePersistenceState}
        activeWorkspaceId={locationWorkspaceId}
        workspaceName={workspaceName}
        onSwitchWorkspace={openSavedWorkspace}
        onSaveWorkspace={saveCurrentWorkspace}
        onRenameWorkspace={renameCurrentWorkspace}
        onSessionTerminated={terminateOpenSession}
        onSessionPreArchived={preArchiveOpenSession}
      />
    );

    return withWorkspaceSyncNotice(
      <WorkspacePaneBoard
        layout={paneLayout}
        openSessions={workspace.openSessions}
        sessions={knownSessions}
        workspaceName={workspaceName}
        workspaceLinks={paneLinks}
        headerWidgets={paneHeaderWidgets}
        sessionNavigation={paneNavigation}
        viewSyncControls={<ForkSyncControls {...forkSync} />}
        selectedPaneId={activeWorkspacePane?.layoutId === paneLayout.id ? activeWorkspacePane.paneId : null}
        onActivePaneChange={selectActiveWorkspacePane}
        desktopTabOrientation={desktopTabOrientation}
        desktopTabRailWidth={desktopTabRailWidth}
        workspacePersistenceState={workspacePersistenceState}
        onChange={updateWorkspacePaneView}
        onDelete={deleteWorkspacePaneView}
        onExit={exitWorkspacePaneView}
        renderSession={(sessionName, paneId, active, onActivate, focusRequestToken) => (
          <ConsoleScreen
            key={`${paneLayout.id}:${paneId}:${sessionName}`}
            sessionName={sessionName}
            embedded
            instanceId={`${paneLayout.id}-${paneId}`}
            barVisibility={{ stagedInput: consoleBars.stagedInput }}
            onBarVisibilityChange={setConsoleBarVisibility}
            keyboardShortcutsEnabled={active}
            onActivate={onActivate}
            terminalFocusRequest={focusRequestToken}
            sessionRecovery={recoveryByName.get(sessionName) ?? null}
            onRecreateSession={() => recreateWorkspaceSession({ name: sessionName, recovery: recoveryByName.get(sessionName) })}
            recreateSessionBusy={recreatingSession === sessionName}
            sessionSnapshot={knownSessions.find(
              (session) => session.name === sessionName,
            ) ?? null}
            workspaceId={hydratedWorkspaceId === locationWorkspaceId
              ? locationWorkspaceId
              : null}
            workspaceName={workspaceName}
            onBack={exitWorkspacePaneView}
            onSessionUpdate={updateKnownSession}
            onSessionRead={checkSessionReady}
            onWorkspacePinChange={sessionWorkspacePinChanged}
            callbackSessionActive={workspaceCallbackSessions.includes(sessionName)}
            callbackSessionBusy={workspaceCallbackBusy}
            onToggleCallbackSession={() => toggleWorkspaceCallbackSession(sessionName)}
            onSessionWorkspaceTransfer={transferOpenSessionsToWorkspace}
            onRequestSessionPlacement={requestBulkWorkspaceTransfer}
            workspaceTransferSessionNames={orderedSelectedWorkspaceTabs.length > 1
              ? orderedSelectedWorkspaceTabs
              : undefined}
            workspaceTransferPinnedSessionNames={selectedWorkspacePinnedTabs}
            workspaceTransferDisabled={workspacePersistenceState === "loading"
              || workspacePersistenceState === "error"}
            onSessionRenamed={renameOpenSession}
            onSessionTerminated={terminateOpenSession}
            onSessionPreArchived={preArchiveOpenSession}
            onSessionCopied={completeCopiedSession}
            onSplitWorkspace={splitSessionIntoNewWorkspace}
            forkSync={forkSync}
            onSplitEphemeralTab={openEphemeralSessionTab}
            splitWorkspaceSelectionCount={selectedWorkspaceTabs.length}
            copySessionDisabled={workspaceBindingPending}
            renameWarning={knownSessions.find((item) => item.name === sessionName)
              ? renameWarnings.get(
                  knownSessions.find((item) => item.name === sessionName)!.id,
                ) ?? null
              : null}
            onDismissRenameWarning={dismissRenameWarning}
          />
        )}
      />,
    );
  }

  if (activeRoute) {
    const { sessionName, recentsOpen } = activeRoute;
    const liveSession = knownSessions.find((session) => session.name === sessionName);
    const sessionRecovery = recoveryByName.get(sessionName) ?? null;
    const renameWarning = liveSession
      ? renameWarnings.get(liveSession.id) || null
      : [...renameWarnings.values()].find((warning) => (
        warning.sessionName === sessionName
      )) || null;
    return withWorkspaceSyncNotice(
      <ConsoleScreen
        sessionName={sessionName}
        sessionRecovery={sessionRecovery}
        onRecreateSession={() => recreateWorkspaceSession({
          name: sessionName,
          recovery: sessionRecovery ?? undefined,
        })}
        onForgetSession={sessionRecovery
          ? () => forgetWorkspaceSession(sessionRecovery)
          : undefined}
        recreateSessionBusy={recreatingSession === sessionName}
        missingSessionCount={workspaceRecoveryTargets.length}
        onRecreateAllMissing={openRecreateDialog}
        temporaryTerminalKey={temporaryTerminalKey}
        onTemporaryTerminalUsed={onTemporaryTerminalUsed}
        workspaceId={hydratedWorkspaceId === locationWorkspaceId
          ? locationWorkspaceId
          : null}
        workspaceName={workspaceName}
        headerNotes={(
          <div className="workspace-header-widgets">
            <ScopedStickyNotes
              sessionName={sessionName}
              workspaceId={hydratedWorkspaceId === locationWorkspaceId
                ? locationWorkspaceId
                : null}
              workspaceName={workspaceName}
            />
            <WorkspaceTimer
              sessionName={sessionName}
              workspaceId={hydratedWorkspaceId === locationWorkspaceId
                ? locationWorkspaceId
                : null}
              workspaceKey={temporaryTerminalKey}
              workspaceName={workspaceName}
              sessionIdentity={timerSessionIdentity(liveSession, sessionName)}
            />
            <HostPulse
              sessionName={sessionName}
              workspaceId={hydratedWorkspaceId === locationWorkspaceId
                ? locationWorkspaceId
                : null}
              workspaceName={workspaceName}
            />
          </div>
        )}
        callbackControl={renderCallbackList(sessionName)}
        workspaceLinks={(
          <WorkspaceQuickLinks
            sessionName={sessionName}
            workspaceId={hydratedWorkspaceId === locationWorkspaceId
              ? locationWorkspaceId
              : null}
            workspaceName={workspaceName}
          />
        )}
        onBack={returnToDashboard}
        dashboardWindowHref={dashboardWindowHref}
        workspaceOverlayOpen={recentsOpen}
        onOpenTabSearch={openTabSearch}
        tabSearchOpen={tabSearchOpen}
        sessionHistoryBack={sessionNavigationHistory.previousSession}
        sessionHistoryForward={sessionNavigationHistory.nextSession}
        onNavigateSessionHistory={navigateSessionHistory}
        mobileMode={mobileConsoleMode}
        onMobileModeChange={setMobileConsoleMode}
        onOpenWorkspaceOverview={openRecents}
        onCloseWorkspaceOverview={closeRecents}
        barVisibility={consoleBars}
        onBarVisibilityChange={setConsoleBarVisibility}
        desktopTabOrientation={desktopTabOrientation}
        onDesktopTabOrientationChange={setDesktopTabOrientation}
        tabActionsVisible={desktopTabActionsVisible}
        onTabActionsVisibilityChange={setDesktopTabActionsVisible}
        desktopTabRailWidth={desktopTabRailWidth}
        onDesktopTabRailWidthChange={setDesktopTabRailWidth}
        historyPanelWidth={historyPanelWidth}
        onHistoryPanelWidthChange={setHistoryPanelWidth}
        onSessionsChange={replaceKnownSessions}
        onSessionUpdate={updateKnownSession}
        onSessionRead={checkSessionReady}
        onWorkspacePinChange={sessionWorkspacePinChanged}
        callbackSessionActive={workspaceCallbackSessions.includes(sessionName)}
        callbackSessionBusy={workspaceCallbackBusy}
        onToggleCallbackSession={() => toggleWorkspaceCallbackSession(sessionName)}
        onSessionWorkspaceTransfer={transferOpenSessionsToWorkspace}
        onRequestSessionPlacement={requestBulkWorkspaceTransfer}
        workspaceTransferSessionNames={orderedSelectedWorkspaceTabs.length > 1
          ? orderedSelectedWorkspaceTabs
          : undefined}
        workspaceTransferPinnedSessionNames={selectedWorkspacePinnedTabs}
        workspaceTransferDisabled={workspacePersistenceState === "loading"
          || workspacePersistenceState === "error"}
        onSessionRenamed={renameOpenSession}
        onSessionTerminated={terminateOpenSession}
        onSessionPreArchived={preArchiveOpenSession}
        onSessionCopied={completeCopiedSession}
        onSplitWorkspace={splitSessionIntoNewWorkspace}
        forkSync={forkSync}
        onSplitEphemeralTab={openEphemeralSessionTab}
        splitWorkspaceSelectionCount={selectedWorkspaceTabs.length}
        copySessionDisabled={workspaceBindingPending}
        renameWarning={renameWarning}
        onDismissRenameWarning={dismissRenameWarning}
        sessionNavigation={(
          <SessionWorkspaceNavigation
            activeSession={sessionName}
            onToggleConsoleControls={toggleConsoleControls}
            separators={workspaceSeparators.anchors}
            separatorsBefore={workspaceSeparators.beforeAnchors}
            separatorsBusy={workspaceSeparators.busy}
            separatorsError={workspaceSeparators.error}
            onChangeSeparator={workspaceSeparators.change}
            onCrossSeparator={workspaceSeparators.cross}
            openSessions={workspace.openSessions}
            recentSessions={workspace.recentSessions}
            groups={workspace.groups}
            sessionParents={workspace.parents}
            folds={workspace.folds}
            onFoldTabs={foldSessionTabs}
            onUnfoldTabs={unfoldSessionTabs}
            onFoldAndCloseTabs={foldActions.foldAndClose}
            onDeleteFold={foldActions.deleteFold}
            foldCloseDisabledReason={foldCloseDisabledReason}
            onRecoverFoldSession={foldActions.recover}
            sessions={knownSessions}
            uncheckedReadySessions={uncheckedReadySessions}
            onMarkSessionUnread={markSessionUnread}
            recentsOpen={recentsOpen}
            tabsVisible={consoleBars.sessionTabs}
            tabActionsVisible={desktopTabActionsVisible}
            orientation={desktopTabOrientation}
            desktopTabRailWidth={desktopTabRailWidth}
            onDesktopTabRailWidthChange={setDesktopTabRailWidth}
            onSelect={switchSession}
            onMoveTab={moveSessionTab}
            onMoveTabs={moveSessionTabs}
            onReparentSession={reparentSessionTab}
            onTabSelectionChange={setSelectedWorkspaceTabs}
            onTransferSelectedSessions={requestBulkWorkspaceTransfer}
            onBulkSessionAction={requestBulkSessionAction}
            onSortTabsByWorkingState={sortSessionTabsByWorkingState}
            onToggleTabActions={() => setDesktopTabActionsVisible(
              !desktopTabActionsVisible,
            )}
            onSaveTabGroup={saveTabGroup}
            onAddTabsToGroup={addTabsToGroup}
            onDeleteTabGroup={deleteTabGroup}
            onToggleTabGroup={toggleTabGroup}
            onMoveTabGroup={moveTabGroup}
            onOpenTabInNewWindow={openSessionInNewWindow}
            onCloseTab={closeSessionTab}
            onOpenRecents={openRecents}
            sessionHistoryBack={sessionNavigationHistory.previousSession}
            sessionHistoryForward={sessionNavigationHistory.nextSession}
            onNavigateSessionHistory={navigateSessionHistory}
            onCloseRecents={closeRecents}
            onClearRecents={clearRecents}
            onOpenDashboard={returnToDashboard}
            dashboardWindowHref={dashboardWindowHref}
            onNewSession={openNewSession}
            onAddSession={addSessionToWorkspace}
            onQuickNewSession={createQuickSession}
            onToggleCallbackSession={() => toggleWorkspaceCallbackSession(sessionName)}
            quickNewSessionBusy={quickSessionBusy}
            quickNewSessionError={quickSessionError}
            onDismissQuickNewSessionError={() => setQuickSessionError(null)}
            onOpenTabSearch={openTabSearch}
            missingSessionCount={workspaceRecoveryTargets.length}
            onRecreateAllMissing={openRecreateDialog}
            recoverableSessions={recoverableSessions}
            onRecreateSession={(name) => recreateWorkspaceSession({
              name,
              recovery: recoveryByName.get(name),
            })}
            paneLayouts={workspacePaneLayouts}
            activePaneLayoutId={null}
            paneLayoutsBusy={workspacePaneLayoutsBusy}
            onSelectPaneLayout={selectWorkspacePaneLayout}
            onCreatePaneLayout={createWorkspacePaneView}
            workspacePersistenceState={workspacePersistenceState}
            activeWorkspaceId={locationWorkspaceId}
            workspaceName={workspaceName}
            onSwitchWorkspace={openSavedWorkspace}
            onSaveWorkspace={saveCurrentWorkspace}
            onRenameWorkspace={renameCurrentWorkspace}
            onSessionTerminated={terminateOpenSession}
            onSessionPreArchived={preArchiveOpenSession}
          />
        )}
      />
    );
  }

  if (newSessionRoute) {
    return withWorkspaceSyncNotice(
      <RoutedNewSessionScreen
        onCreated={completeNewSession}
        onCancel={closeNewSessionView}
        onActiveChange={setNewSessionViewActive}
        workspaceLoading={workspaceBindingPending}
        desktopTabOrientation={desktopTabOrientation}
        sessionNavigation={(
          <SessionWorkspaceNavigation
            activeSession={null}
            separators={workspaceSeparators.anchors}
            separatorsBefore={workspaceSeparators.beforeAnchors}
            separatorsBusy={workspaceSeparators.busy}
            separatorsError={workspaceSeparators.error}
            onChangeSeparator={workspaceSeparators.change}
            onCrossSeparator={workspaceSeparators.cross}
            openSessions={workspace.openSessions}
            recentSessions={workspace.recentSessions}
            groups={workspace.groups}
            sessionParents={workspace.parents}
            folds={workspace.folds}
            onFoldTabs={foldSessionTabs}
            onUnfoldTabs={unfoldSessionTabs}
            onFoldAndCloseTabs={foldActions.foldAndClose}
            onDeleteFold={foldActions.deleteFold}
            foldCloseDisabledReason={foldCloseDisabledReason}
            onRecoverFoldSession={foldActions.recover}
            sessions={knownSessions}
            uncheckedReadySessions={uncheckedReadySessions}
            onMarkSessionUnread={markSessionUnread}
            recentsOpen={newSessionRoute.recentsOpen}
            newSessionActive
            tabActionsVisible={desktopTabActionsVisible}
            orientation={desktopTabOrientation}
            desktopTabRailWidth={desktopTabRailWidth}
            onDesktopTabRailWidthChange={setDesktopTabRailWidth}
            onSelect={switchSession}
            onMoveTab={moveSessionTab}
            onMoveTabs={moveSessionTabs}
            onReparentSession={reparentSessionTab}
            onTabSelectionChange={setSelectedWorkspaceTabs}
            onTransferSelectedSessions={requestBulkWorkspaceTransfer}
            onBulkSessionAction={requestBulkSessionAction}
            onSortTabsByWorkingState={sortSessionTabsByWorkingState}
            onToggleTabActions={() => setDesktopTabActionsVisible(
              !desktopTabActionsVisible,
            )}
            onSaveTabGroup={saveTabGroup}
            onAddTabsToGroup={addTabsToGroup}
            onDeleteTabGroup={deleteTabGroup}
            onToggleTabGroup={toggleTabGroup}
            onMoveTabGroup={moveTabGroup}
            onOpenTabInNewWindow={openSessionInNewWindow}
            onCloseTab={closeSessionTab}
            onCloseNewSession={closeNewSessionView}
            onOpenRecents={openRecents}
            sessionHistoryBack={sessionNavigationHistory.previousSession}
            sessionHistoryForward={sessionNavigationHistory.nextSession}
            onNavigateSessionHistory={navigateSessionHistory}
            onCloseRecents={closeRecents}
            onClearRecents={clearRecents}
            onOpenDashboard={returnToDashboard}
            dashboardWindowHref={dashboardWindowHref}
            onNewSession={openNewSession}
            onAddSession={addSessionToWorkspace}
            onQuickNewSession={createQuickSession}
            onToggleCallbackSession={undefined}
            quickNewSessionBusy={quickSessionBusy}
            quickNewSessionError={quickSessionError}
            onDismissQuickNewSessionError={() => setQuickSessionError(null)}
            onOpenTabSearch={openTabSearch}
            missingSessionCount={workspaceRecoveryTargets.length}
            onRecreateAllMissing={openRecreateDialog}
            recoverableSessions={recoverableSessions}
            onRecreateSession={(name) => recreateWorkspaceSession({
              name,
              recovery: recoveryByName.get(name),
            })}
            paneLayouts={workspacePaneLayouts}
            activePaneLayoutId={null}
            paneLayoutsBusy={workspacePaneLayoutsBusy}
            onSelectPaneLayout={selectWorkspacePaneLayout}
            onCreatePaneLayout={createWorkspacePaneView}
            workspacePersistenceState={workspacePersistenceState}
            activeWorkspaceId={locationWorkspaceId}
            workspaceName={workspaceName}
            onSwitchWorkspace={openSavedWorkspace}
            onSaveWorkspace={saveCurrentWorkspace}
            onRenameWorkspace={renameCurrentWorkspace}
            onSessionTerminated={terminateOpenSession}
            onSessionPreArchived={preArchiveOpenSession}
          />
        )}
      />
    );
  }

  if (location.path === "/snippets" || location.path === "/snippets/") {
    return withWorkspaceSyncNotice(
      <SnippetLibrary onOpenSessions={returnFromSnippets} />,
    );
  }

  if (isBareSessionIndexRoute(location.path) && locationWorkspaceId && !workspaceSyncProblem) {
    return withWorkspaceSyncNotice(
      <main className="workspace-pane-loading">
        <p>Opening saved workspace...</p>
      </main>,
    );
  }

  const workspaceOrderedReturn = workspace.recentSessions.find(
    (sessionName) => workspace.openSessions.includes(sessionName),
  ) ?? workspace.openSessions.at(-1);
  const workspaceReturnSession = hydratedWorkspaceId
    ? workspace.recentSessions.find((sessionName) => (
        workspace.openSessions.includes(sessionName)
        && knownSessions.some((session) => session.name === sessionName)
      )) ?? workspace.openSessions.find((sessionName) => (
        knownSessions.some((session) => session.name === sessionName)
      )) ?? workspaceOrderedReturn
    : workspaceOrderedReturn;
  const workspaceLiveTabCount = workspace.openSessions.filter((sessionName) => (
    knownSessions.some((session) => session.name === sessionName)
  )).length;

  return withWorkspaceSyncNotice(
    <SessionDashboard
      headerWidgets={renderCallbackList(workspaceReturnSession ?? "", true)}
      onOpen={openSession}
      onOpenInput={openSessionInput}
      onResumeWorkspace={workspaceReturnSession ? resumeWorkspace : undefined}
      workspaceReturnSession={workspaceReturnSession}
      workspaceTabCount={workspace.openSessions.length}
      workspaceLiveTabCount={workspaceLiveTabCount}
      onOpenSnippets={openSnippets}
      onNewSession={openNewSession}
      onSessionsChange={replaceKnownSessions}
      currentWorkspaceTabs={workspace.openSessions}
      currentWorkspaceGroups={workspace.groups}
      currentWorkspaceParents={workspace.parents}
      activeSession={workspaceReturnSession ?? null}
      activeWorkspaceId={hydratedWorkspaceId}
      onOpenSavedWorkspace={openSavedWorkspace}
      onSavedWorkspaceDeleted={savedWorkspaceDeleted}
      onSavedWorkspaceUpdated={savedWorkspaceUpdated}
      onForgetSession={forgetWorkspaceSession}
      recoveryRefreshKey={recoveryRefreshKey}
      onWorkspacePinChange={sessionWorkspacePinChanged}
      onSessionTerminated={terminateOpenSession}
    />
  );
}

function AppView() {
  const [location, setLocation] = useState(currentLocation);
  const route = parseSessionRoute(location.path);
  const ephemeralSession = route && new URLSearchParams(location.search).get("ephemeral") === "1"
    ? route.sessionName : null;

  useEffect(() => {
    const update = () => setLocation(currentLocation());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  useEffect(() => {
    if (ephemeralSession === null) return;
    // Even a pasted URL containing old workspace parameters must stay isolated.
    window.history.replaceState(null, "", ephemeralSessionHref(ephemeralSession));
  }, [ephemeralSession, location.path, location.search]);

  const renameEphemeralSession = useCallback((name: string) => {
    window.history.replaceState(null, "", ephemeralSessionHref(name));
    setLocation(currentLocation());
  }, []);

  if (location.path === "/worker" || location.path === "/worker/") {
    return <WorkerTerminalScreen search={location.search} />;
  }

  return ephemeralSession === null ? <AppRoutes /> : (
    <EphemeralSessionScreen sessionName={ephemeralSession} onSessionRenamed={renameEphemeralSession} />
  );
}

export function App() {
  return (
    <ThemeProvider>
      <ShortcutSettingsProvider>
        <AppView />
      </ShortcutSettingsProvider>
    </ThemeProvider>
  );
}
