import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import {
  ApiRequestError,
  appendToNotebook,
  getCommonNotebook,
  getSessionNotebook,
  getWorkspaceNotebook,
  replaceCommonNotebook,
  replaceSessionNotebook,
  replaceWorkspaceNotebook,
  type ScopedNoteNotebook,
  type ScopedNotePage,
} from "../api";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ListIcon,
  MemoIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from "../icons";
import { FocusStickyNotesContext } from "./FocusStickyNotesContext";
import { NoteClips, NoteStorageButton, useNoteStorage } from "./NoteClips";
import { NOTE_CAPTURE_OPEN, rememberCapturePage, rememberedCapturePage, type NoteCaptureDestination, type NoteCaptureTargetUsage } from "../noteCaptures";
import { appendNoteText, removeNoteText } from "../noteText";
import { useTerminalSelection, type TerminalSelection } from "../terminalSelection";
import { AddSelectionButton, SelectionNoteToast, type SelectionNoteStatus, type SelectionNotice } from "./SelectionToNote";

export const MAX_SCOPED_NOTE_PAGES = 128;
export const MAX_SCOPED_NOTE_PAGE_NAME_LENGTH = 80;
export const DEFAULT_SCOPED_NOTE_WINDOW_WIDTH = 430;
export const DEFAULT_SCOPED_NOTE_WINDOW_HEIGHT = 430;
export const MIN_SCOPED_NOTE_WINDOW_WIDTH = 220;
export const MIN_SCOPED_NOTE_WINDOW_HEIGHT = 210;
export const SCOPED_NOTE_SIZE_PRESETS = {
  small: { width: DEFAULT_SCOPED_NOTE_WINDOW_WIDTH, height: DEFAULT_SCOPED_NOTE_WINDOW_HEIGHT },
  medium: { width: 640, height: 560 },
  large: { width: 860, height: 720 },
} as const;
export const SCOPED_NOTE_DEFAULT_SIZE_STORAGE_KEY = "muxdeck.scoped-note-default-size.v1";
const NOTE_DEFAULT_SIZE_EVENT = "muxdeck:note-default-size";
const NOTE_AUTOSAVE_DELAY_MS = 650;
const NOTE_WINDOW_MARGIN = 12;
const NOTE_WINDOW_KEYBOARD_STEP = 12;
const NOTE_WINDOW_KEYBOARD_LARGE_STEP = 32;
const DESKTOP_SCOPED_NOTE_QUERY = "(min-width: 1025px), (min-width: 641px) and (min-height: 501px) and (pointer: fine)";
const LEGACY_SCOPED_NOTE_WINDOW_STORAGE_PREFIX = "muxdeck.scoped-note-window.v1:";
export const SCOPED_NOTE_WINDOW_STORAGE_PREFIX = "muxdeck.scoped-note-window.v2:";

type NoteScope = "common" | "workspace" | "session";
type SaveState = "saved" | "pending" | "saving" | "error";
type NoteSizePreset = keyof typeof SCOPED_NOTE_SIZE_PRESETS;
type NoteDefaultSize = NoteSizePreset | "remember";
const NOTE_SIZE_LABELS: Record<NoteSizePreset, string> = {
  small: "Small",
  medium: "Medium",
  large: "Large",
};

function validNoteDefaultSize(value: unknown): value is NoteDefaultSize {
  return value === "remember" || value === "small" || value === "medium" || value === "large";
}

function readNoteDefaultSize(): NoteDefaultSize {
  try {
    const value = window.localStorage.getItem(SCOPED_NOTE_DEFAULT_SIZE_STORAGE_KEY);
    return validNoteDefaultSize(value) ? value : "remember";
  } catch {
    return "remember";
  }
}

function useNoteDefaultSize() {
  const [defaultSize, setDefaultSize] = useState<NoteDefaultSize>(readNoteDefaultSize);
  useEffect(() => {
    const fromStorage = (event: StorageEvent) => {
      if (event.key === SCOPED_NOTE_DEFAULT_SIZE_STORAGE_KEY || event.key === null) {
        setDefaultSize(readNoteDefaultSize());
      }
    };
    const fromWindow = (event: Event) => {
      const value: unknown = (event as CustomEvent).detail;
      if (validNoteDefaultSize(value)) setDefaultSize(value);
    };
    window.addEventListener("storage", fromStorage);
    window.addEventListener(NOTE_DEFAULT_SIZE_EVENT, fromWindow);
    return () => {
      window.removeEventListener("storage", fromStorage);
      window.removeEventListener(NOTE_DEFAULT_SIZE_EVENT, fromWindow);
    };
  }, []);
  const update = useCallback((value: NoteDefaultSize) => {
    setDefaultSize(value);
    try {
      window.localStorage.setItem(SCOPED_NOTE_DEFAULT_SIZE_STORAGE_KEY, value);
    } catch {
      // Keep the preference for this page when browser storage is unavailable.
    }
    window.dispatchEvent(new CustomEvent(NOTE_DEFAULT_SIZE_EVENT, { detail: value }));
  }, []);
  return [defaultSize, update] as const;
}

interface FloatingNotePosition {
  x: number;
  y: number;
}

interface FloatingNoteSize {
  width: number;
  height: number;
}

type FloatingNoteResizeCorner =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

interface FloatingNoteGeometry {
  position: FloatingNotePosition;
  size: FloatingNoteSize;
}

interface NoteWindowPreference {
  open: boolean;
  floating: boolean;
  pinned: boolean;
  position: FloatingNotePosition | null;
  size: FloatingNoteSize | null;
  selectedPageId: string | null;
  sidebarOpen: boolean;
}

interface OpenNoteEditor {
  key: string;
  scope: NoteScope;
  identity: string;
  scopeName: string;
  notebook: ScopedNoteNotebook;
  pinned: boolean;
  position: FloatingNotePosition;
  size: FloatingNoteSize;
  focusOnMount: boolean;
  selectedPageId: string;
  sidebarOpen: boolean;
}

/** Lets a selection go into a note whose window is open and may hold unsaved text. */
interface NoteEditorHandle {
  /** Changes a page of the draft and saves it. Returns null when that is not possible. */
  editPage: (pageId: string, edit: (content: string) => string | null) => ScopedNoteNotebook | null;
}

/** A selection that was sent to a note, and what is needed to take it back. */
interface AddedSelection extends SelectionNotice {
  selection: TerminalSelection;
  scope: NoteScope;
  identity: string;
  pageId?: string;
}

interface ScopedStickyNotesProps {
  sessionName: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
}

interface NoteSnapshot {
  identity: string | null;
  notebook: ScopedNoteNotebook;
  loading: boolean;
  error: string | null;
}

interface StickyNoteEditorProps {
  ref?: Ref<NoteEditorHandle>;
  editorKey: string;
  scope: NoteScope;
  scopeName: string;
  identity: string;
  sourceSessionName: string;
  workspaceId: string | null;
  notebook: ScopedNoteNotebook;
  pinned: boolean;
  position: FloatingNotePosition;
  size: FloatingNoteSize;
  focusOnMount: boolean;
  active: boolean;
  selectedPageId: string;
  sidebarOpen: boolean;
  defaultSize: NoteDefaultSize;
  onDefaultSizeChange: (value: NoteDefaultSize) => void;
  onSave: (notebook: ScopedNoteNotebook) => Promise<ScopedNoteNotebook>;
  onReload: (signal: AbortSignal) => Promise<ScopedNoteNotebook>;
  onClose: () => void;
  onPinnedChange: (pinned: boolean) => void;
  onPositionChange: (position: FloatingNotePosition) => void;
  onPositionCommit: (position: FloatingNotePosition) => void;
  onSizeChange: (size: FloatingNoteSize) => void;
  onGeometryCommit: (geometry: FloatingNoteGeometry) => void;
  onSelectedPageChange: (pageId: string) => void;
  onSidebarOpenChange: (open: boolean) => void;
  onActivate: () => void;
}

function emptyNotebook(): ScopedNoteNotebook {
  return { pages: [{ id: "main", name: "Page 1", content: "" }] };
}

function noteEditorKey(scope: NoteScope, identity: string): string {
  return `${scope}:${identity}`;
}

function noteWorkspaceIdentity(
  workspaceId: string | null,
  sessionName: string,
): string {
  return workspaceId ? `workspace:${workspaceId}` : `temporary:${sessionName}`;
}

function noteWindowKey(
  workspaceIdentity: string,
  scope: NoteScope,
  identity: string,
): string {
  return `${workspaceIdentity}:${noteEditorKey(scope, identity)}`;
}

function validFloatingNotePosition(value: unknown): value is FloatingNotePosition {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<FloatingNotePosition>;
  return Number.isFinite(candidate.x) && Number.isFinite(candidate.y);
}

function validFloatingNoteSize(value: unknown): value is FloatingNoteSize {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<FloatingNoteSize>;
  return Number.isFinite(candidate.width)
    && Number.isFinite(candidate.height)
    && Number(candidate.width) > 0
    && Number(candidate.height) > 0;
}

function parseNoteWindowPreference(raw: string): NoteWindowPreference | null {
  try {
    const candidate = JSON.parse(raw) as Partial<NoteWindowPreference>;
    const pinned = candidate.pinned === true;
    const open = candidate.open === true || (candidate.open === undefined && pinned);
    return {
      open,
      floating: true,
      pinned: open && pinned,
      position: validFloatingNotePosition(candidate.position)
        ? candidate.position
        : null,
      size: validFloatingNoteSize(candidate.size) ? candidate.size : null,
      selectedPageId: typeof candidate.selectedPageId === "string"
        && candidate.selectedPageId
        ? candidate.selectedPageId
        : null,
      sidebarOpen: candidate.sidebarOpen === true,
    };
  } catch {
    return null;
  }
}

function readNoteWindowPreference(
  key: string,
  legacyKey: string,
): NoteWindowPreference {
  const fallback: NoteWindowPreference = {
    open: false,
    floating: true,
    pinned: false,
    position: null,
    size: null,
    selectedPageId: null,
    sidebarOpen: false,
  };
  try {
    const raw = window.localStorage.getItem(`${SCOPED_NOTE_WINDOW_STORAGE_PREFIX}${key}`);
    if (raw) return parseNoteWindowPreference(raw) ?? fallback;
    const legacyRaw = window.localStorage.getItem(
      `${LEGACY_SCOPED_NOTE_WINDOW_STORAGE_PREFIX}${legacyKey}`,
    );
    return legacyRaw ? parseNoteWindowPreference(legacyRaw) ?? fallback : fallback;
  } catch {
    return fallback;
  }
}

function writeNoteWindowPreference(
  key: string,
  preference: NoteWindowPreference,
): void {
  try {
    window.localStorage.setItem(
      `${SCOPED_NOTE_WINDOW_STORAGE_PREFIX}${key}`,
      JSON.stringify(preference),
    );
  } catch {
    // Layout preferences are optional; note content still saves to the server.
  }
}

function floatingNoteViewport(): { width: number; height: number } {
  return {
    width: window.visualViewport?.width ?? window.innerWidth,
    height: window.visualViewport?.height ?? window.innerHeight,
  };
}

function clampFloatingNoteSize(
  size: FloatingNoteSize,
  position?: FloatingNotePosition,
): FloatingNoteSize {
  const viewport = floatingNoteViewport();
  const maxWidth = Math.max(
    MIN_SCOPED_NOTE_WINDOW_WIDTH,
    viewport.width - (position?.x ?? NOTE_WINDOW_MARGIN) - NOTE_WINDOW_MARGIN,
  );
  const maxHeight = Math.max(
    MIN_SCOPED_NOTE_WINDOW_HEIGHT,
    viewport.height - (position?.y ?? NOTE_WINDOW_MARGIN) - NOTE_WINDOW_MARGIN,
  );
  return {
    width: Math.round(Math.min(
      maxWidth,
      Math.max(MIN_SCOPED_NOTE_WINDOW_WIDTH, size.width),
    )),
    height: Math.round(Math.min(
      maxHeight,
      Math.max(MIN_SCOPED_NOTE_WINDOW_HEIGHT, size.height),
    )),
  };
}

function resizeFloatingNoteFromCorner(
  position: FloatingNotePosition,
  size: FloatingNoteSize,
  requestedSize: FloatingNoteSize,
  corner: FloatingNoteResizeCorner,
): FloatingNoteGeometry {
  const viewport = floatingNoteViewport();
  const fromLeft = corner.endsWith("left");
  const fromTop = corner.startsWith("top");
  const anchoredRight = position.x + size.width;
  const anchoredBottom = position.y + size.height;
  const availableWidth = fromLeft
    ? anchoredRight - NOTE_WINDOW_MARGIN
    : viewport.width - position.x - NOTE_WINDOW_MARGIN;
  const availableHeight = fromTop
    ? anchoredBottom - NOTE_WINDOW_MARGIN
    : viewport.height - position.y - NOTE_WINDOW_MARGIN;
  const nextSize = {
    width: Math.round(Math.min(
      Math.max(MIN_SCOPED_NOTE_WINDOW_WIDTH, availableWidth),
      Math.max(MIN_SCOPED_NOTE_WINDOW_WIDTH, requestedSize.width),
    )),
    height: Math.round(Math.min(
      Math.max(MIN_SCOPED_NOTE_WINDOW_HEIGHT, availableHeight),
      Math.max(MIN_SCOPED_NOTE_WINDOW_HEIGHT, requestedSize.height),
    )),
  };
  return {
    position: {
      x: Math.round(fromLeft ? anchoredRight - nextSize.width : position.x),
      y: Math.round(fromTop ? anchoredBottom - nextSize.height : position.y),
    },
    size: nextSize,
  };
}

function preferredFloatingNoteSize(
  preference: NoteWindowPreference,
  defaultSize: NoteDefaultSize,
): FloatingNoteSize {
  return clampFloatingNoteSize(defaultSize === "remember"
    ? preference.size ?? SCOPED_NOTE_SIZE_PRESETS.small
    : SCOPED_NOTE_SIZE_PRESETS[defaultSize]);
}

function defaultFloatingNotePosition(
  scope: NoteScope,
  size: FloatingNoteSize,
): FloatingNotePosition {
  const index = scope === "common" ? 0 : scope === "workspace" ? 1 : 2;
  return {
    x: Math.max(
      NOTE_WINDOW_MARGIN,
      floatingNoteViewport().width - size.width - 24 - index * 34,
    ),
    y: 92 + index * 54,
  };
}

function clampFloatingNotePosition(
  position: FloatingNotePosition,
  size?: FloatingNoteSize,
  element?: HTMLElement | null,
): FloatingNotePosition {
  const viewport = floatingNoteViewport();
  const rect = element?.getBoundingClientRect();
  const width = size?.width || rect?.width || DEFAULT_SCOPED_NOTE_WINDOW_WIDTH;
  const height = size?.height || rect?.height || DEFAULT_SCOPED_NOTE_WINDOW_HEIGHT;
  return {
    x: Math.round(Math.min(
      Math.max(NOTE_WINDOW_MARGIN, position.x),
      Math.max(NOTE_WINDOW_MARGIN, viewport.width - width - NOTE_WINDOW_MARGIN),
    )),
    y: Math.round(Math.min(
      Math.max(NOTE_WINDOW_MARGIN, position.y),
      Math.max(NOTE_WINDOW_MARGIN, viewport.height - height - NOTE_WINDOW_MARGIN),
    )),
  };
}

function preferredFloatingNotePosition(
  scope: NoteScope,
  preference: NoteWindowPreference,
  size: FloatingNoteSize,
): FloatingNotePosition {
  return clampFloatingNotePosition(
    preference.position ?? defaultFloatingNotePosition(scope, size),
    size,
  );
}

function desktopScopedNotesViewport(): boolean {
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(DESKTOP_SCOPED_NOTE_QUERY).matches;
  }
  const width = window.visualViewport?.width ?? window.innerWidth;
  const height = window.visualViewport?.height ?? window.innerHeight;
  return width > 640 && height > 500;
}

function useDesktopScopedNotes(): boolean {
  const [desktop, setDesktop] = useState(desktopScopedNotesViewport);

  useEffect(() => {
    const query = window.matchMedia?.(DESKTOP_SCOPED_NOTE_QUERY);
    const viewport = window.visualViewport;
    const update = () => setDesktop(desktopScopedNotesViewport());
    update();
    query?.addEventListener?.("change", update);
    window.addEventListener("resize", update);
    viewport?.addEventListener?.("resize", update);
    return () => {
      query?.removeEventListener?.("change", update);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener?.("resize", update);
    };
  }, []);

  return desktop;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function notebookHasContent(notebook: ScopedNoteNotebook): boolean {
  return notebook.pages.some((page) => Boolean(page.content.trim()));
}

function notebookPreview(notebook: ScopedNoteNotebook): string {
  const page = notebook.pages.find((candidate) => candidate.content.trim());
  const preview = page?.content.trim().replace(/\s+/g, " ") || "Add note";
  return notebook.pages.length > 1
    ? `${notebook.pages.length} pages - ${preview}`
    : preview;
}

function newPageId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function notebookSignature(notebook: ScopedNoteNotebook): string {
  return JSON.stringify(notebook.pages);
}

function scopeDescription(scope: NoteScope, scopeName: string): string {
  if (scope === "common") return "Shared in every workspace on this Muxdeck server.";
  if (scope === "workspace") return `Saved only with ${scopeName}.`;
  return `Follows the native tmux session ${scopeName} across workspaces.`;
}

function StickyNoteCard({
  scope,
  snapshot,
  disabledReason,
  open,
  pinned,
  onToggle,
  captureUsage,
  addSelection,
}: {
  scope: NoteScope;
  snapshot: NoteSnapshot;
  disabledReason?: string;
  open: boolean;
  pinned: boolean;
  onToggle: () => void;
  captureUsage?: NoteCaptureTargetUsage;
  /** Button that adds the terminal's selection, while there is one. */
  addSelection?: ReactNode;
}) {
  const label = scope === "common"
    ? "Common"
    : scope === "workspace"
      ? "Workspace"
      : "Session";
  const preview = snapshot.loading
    ? "Loading"
    : snapshot.error
      ? "Unavailable"
      : disabledReason || (captureUsage?.endedImages
        ? `⚠ ${captureUsage.endedImages} images from ended sessions`
        : captureUsage?.captures ? `${captureUsage.captures} captures · ${notebookPreview(snapshot.notebook)}`
          : notebookPreview(snapshot.notebook));
  const disabled = snapshot.loading || Boolean(snapshot.error) || Boolean(disabledReason);
  const savedCharacters = disabled ? null : snapshot.notebook.pages.reduce(
    (total, page) => total + page.content.length, 0,
  );
  const savedCharactersDescription = savedCharacters === null
    ? undefined
    : `${savedCharacters.toLocaleString()} saved ${savedCharacters === 1 ? "character" : "characters"} across all pages`;
  const hasContent = notebookHasContent(snapshot.notebook) || Boolean(captureUsage?.captures);
  const hasNotebook = hasContent || snapshot.notebook.pages.length > 1;
  const windowState = pinned ? "PIN" : open ? "OPEN" : null;
  const actionLabel = open
    ? `Hide ${label.toLowerCase()} note`
    : `${hasNotebook ? "Edit" : "Add"} ${label.toLowerCase()} note`;

  const addButton = disabled ? null : addSelection;

  return (
    <div className={`scoped-sticky-note-slot${addButton ? " has-selection" : ""}`}>
      <button
        type="button"
        className={[
          "scoped-sticky-note",
          captureUsage?.endedImages ? "has-storage-warning" : "",
          scope,
          hasNotebook ? "has-note" : "empty",
          snapshot.error ? "error" : "",
          open ? "window-open" : "",
          pinned ? "window-pinned" : "",
        ].filter(Boolean).join(" ")}
        onClick={onToggle}
        disabled={disabled}
        aria-label={actionLabel}
        aria-description={savedCharactersDescription}
        aria-expanded={open}
        title={disabledReason || snapshot.error || (open
          ? `Hide ${label.toLowerCase()} note`
          : `${label}: ${notebookPreview(snapshot.notebook)}`)}
      >
        <MemoIcon />
        <span>
          <strong>{label}</strong>
          <small>{preview}</small>
        </span>
        {windowState && (
          <em className="scoped-sticky-note-window-state" aria-hidden="true">
            {windowState}
          </em>
        )}
        <em
          className="scoped-sticky-note-character-count"
          aria-hidden="true"
          title={savedCharactersDescription}
        >
          {savedCharacters === null ? "—" : savedCharacters.toLocaleString("en", {
            notation: "compact", maximumFractionDigits: 1,
          })}
        </em>
      </button>
      {addButton}
    </div>
  );
}

function StickyNoteEditor({
  ref,
  editorKey,
  scope,
  scopeName,
  identity,
  sourceSessionName,
  workspaceId,
  notebook,
  pinned,
  position,
  size,
  focusOnMount,
  active,
  selectedPageId,
  sidebarOpen,
  defaultSize,
  onDefaultSizeChange,
  onSave,
  onReload,
  onClose,
  onPinnedChange,
  onPositionChange,
  onPositionCommit,
  onSizeChange,
  onGeometryCommit,
  onSelectedPageChange,
  onSidebarOpenChange,
  onActivate,
}: StickyNoteEditorProps) {
  const headingId = useId();
  const descriptionId = useId();
  const textareaId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pageNameInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const refreshControllerRef = useRef<AbortController | null>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const draftRef = useRef(notebook);
  const savedRevisionRef = useRef(notebook.revision);
  const conflictRef = useRef(false);
  const lastQueuedRef = useRef(notebookSignature(notebook));
  const failedValueRef = useRef<string | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const latestRequestRef = useRef<{
    signature: string;
    promise: Promise<boolean>;
  } | null>(null);
  const requestVersionRef = useRef(0);
  const queuedRequestCountRef = useRef(0);
  const autosaveTimerRef = useRef<number | null>(null);
  const interactionCleanupRef = useRef<(() => void) | null>(null);
  const [draft, setDraft] = useState(notebook);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"closing" | "refreshing" | null>(null);
  const busy = pendingAction !== null;
  const [lastSizePreset, setLastSizePreset] = useState<NoteSizePreset>(
    defaultSize === "remember" ? "small" : defaultSize,
  );
  const matchingSizePresets = (Object.keys(SCOPED_NOTE_SIZE_PRESETS) as NoteSizePreset[])
    .filter((preset) => {
      const fitted = clampFloatingNoteSize(SCOPED_NOTE_SIZE_PRESETS[preset]);
      return size.width === fitted.width && size.height === fitted.height;
    });
  const activeSizePreset = matchingSizePresets.includes(lastSizePreset)
    ? lastSizePreset
    : matchingSizePresets[0];
  const label = scope === "common" ? "Common" : scopeName;
  const selectedIndex = Math.max(
    0,
    draft.pages.findIndex((page) => page.id === selectedPageId),
  );
  const selectedPage = draft.pages[selectedIndex] ?? draft.pages[0];
  useEffect(() => {
    rememberCapturePage({ scope, target: identity, pageId: selectedPage.id });
  }, [scope, identity, selectedPage.id]);
  const pageNameRef = useRef(selectedPage.name);
  const [pageName, setPageName] = useState(selectedPage.name);

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current === null) return;
    window.clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = null;
  }, []);

  const enqueueSave = useCallback((
    value: ScopedNoteNotebook,
    forceRetry = false,
  ): Promise<boolean> => {
    const signature = notebookSignature(value);
    const latestRequest = latestRequestRef.current;
    if (
      !forceRetry
      && signature === lastQueuedRef.current
      && failedValueRef.current !== signature
    ) {
      return latestRequest?.signature === signature
        ? latestRequest.promise
        : Promise.resolve(true);
    }

    const version = ++requestVersionRef.current;
    lastQueuedRef.current = signature;
    failedValueRef.current = null;
    queuedRequestCountRef.current += 1;
    if (mountedRef.current) {
      setSaveState("saving");
      setSaveError(null);
      setRefreshError(null);
    }

    const operation = queueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (conflictRef.current) throw new ApiRequestError("Notes changed elsewhere. Reload the latest notes before saving.", 409);
        const saved = await onSaveRef.current({ ...value,
          ...(savedRevisionRef.current ? { revision: savedRevisionRef.current } : {}) });
        savedRevisionRef.current = saved.revision;
        return saved;
      });
    queueRef.current = operation.then(() => undefined, () => undefined);
    const result = operation.then(
      () => {
        queuedRequestCountRef.current -= 1;
        if (failedValueRef.current === signature) failedValueRef.current = null;
        if (mountedRef.current && version === requestVersionRef.current) {
          setSaveState(
            notebookSignature(draftRef.current) === signature ? "saved" : "pending",
          );
          setSaveError(null);
        }
        return true;
      },
      (error: unknown) => {
        queuedRequestCountRef.current -= 1;
        failedValueRef.current = signature;
        if (error instanceof ApiRequestError && error.status === 409) {
          conflictRef.current = true;
          if (mountedRef.current) setSaveConflict(true);
        }
        if (mountedRef.current && version === requestVersionRef.current) {
          setSaveState("error");
          setSaveError(conflictRef.current
            ? "Notes changed elsewhere. Your draft is kept here. Reload the latest notes before saving."
            : errorMessage(error, "Unable to save this note."));
        }
        return false;
      },
    );
    latestRequestRef.current = { signature, promise: result };
    return result;
  }, []);

  const scheduleSave = useCallback((value: ScopedNoteNotebook) => {
    const signature = notebookSignature(value);
    clearAutosaveTimer();
    setRefreshError(null);
    if (conflictRef.current) {
      setSaveState("error");
      return;
    }
    if (
      signature === lastQueuedRef.current
      && failedValueRef.current !== signature
    ) {
      setSaveState(queuedRequestCountRef.current > 0 ? "saving" : "saved");
      setSaveError(null);
      return;
    }
    setSaveState("pending");
    setSaveError(null);
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      void enqueueSave(value, failedValueRef.current === signature);
    }, NOTE_AUTOSAVE_DELAY_MS);
  }, [clearAutosaveTimer, enqueueSave]);

  const commitPageName = useCallback((): ScopedNoteNotebook => {
    const current = draftRef.current;
    const pageIndex = current.pages.findIndex((page) => page.id === selectedPageId);
    if (pageIndex < 0) return current;
    const existing = current.pages[pageIndex];
    const normalized = pageNameRef.current.trim() || existing.name;
    pageNameRef.current = normalized;
    setPageName(normalized);
    if (normalized === existing.name) return current;
    const next = {
      pages: current.pages.map((page, index) => (
        index === pageIndex ? { ...page, name: normalized } : page
      )),
    };
    draftRef.current = next;
    setDraft(next);
    scheduleSave(next);
    return next;
  }, [scheduleSave, selectedPageId]);

  const finish = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    clearAutosaveTimer();
    setPendingAction("closing");
    const value = commitPageName();
    const signature = notebookSignature(value);
    const saved = await enqueueSave(value, failedValueRef.current === signature);
    if (!mountedRef.current) return;
    if (saved) {
      onClose();
      return;
    }
    busyRef.current = false;
    setPendingAction(null);
  }, [clearAutosaveTimer, commitPageName, enqueueSave, onClose]);

  const reloadLatest = async () => {
    if (busyRef.current) return;
    const hasUnsavedChanges = conflictRef.current
      || queuedRequestCountRef.current > 0
      || failedValueRef.current !== null
      || notebookSignature(draftRef.current) !== lastQueuedRef.current
      || (pageNameRef.current.trim() || selectedPage.name) !== selectedPage.name;
    if (
      hasUnsavedChanges
      && !window.confirm("Reload the latest saved notes? Your unsaved changes in this window will be discarded.")
    ) return;

    const resumeAutosave = autosaveTimerRef.current !== null;
    clearAutosaveTimer();
    const controller = new AbortController();
    refreshControllerRef.current = controller;
    busyRef.current = true;
    setPendingAction("refreshing");
    setRefreshError(null);
    try {
      await queueRef.current;
      if (controller.signal.aborted) return;
      const saved = await onReload(controller.signal);
      if (controller.signal.aborted) return;
      savedRevisionRef.current = saved.revision;
      conflictRef.current = false;
      failedValueRef.current = null;
      latestRequestRef.current = null;
      lastQueuedRef.current = notebookSignature(saved);
      draftRef.current = saved;
      setDraft(saved);
      const page = saved.pages.find((candidate) => candidate.id === selectedPageId) ?? saved.pages[0];
      pageNameRef.current = page.name;
      setPageName(page.name);
      if (page.id !== selectedPageId) onSelectedPageChange(page.id);
      setSaveConflict(false);
      setSaveError(null);
      setSaveState("saved");
    } catch (error) {
      if (!controller.signal.aborted) {
        if (resumeAutosave) scheduleSave(draftRef.current);
        setRefreshError(errorMessage(error, "Unable to refresh these notes."));
      }
    } finally {
      refreshControllerRef.current = null;
      busyRef.current = false;
      if (mountedRef.current) setPendingAction(null);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearAutosaveTimer();
      refreshControllerRef.current?.abort();
      interactionCleanupRef.current?.();
      document.documentElement.classList.remove(
        "scoped-note-moving",
        "scoped-note-resizing",
        "scoped-note-resizing-top-left",
        "scoped-note-resizing-top-right",
        "scoped-note-resizing-bottom-left",
        "scoped-note-resizing-bottom-right",
      );
      const latestDraft = draftRef.current;
      const latestSignature = notebookSignature(latestDraft);
      if (
        !conflictRef.current && (latestSignature !== lastQueuedRef.current
        || failedValueRef.current === latestSignature)
      ) {
        void queueRef.current
          .catch(() => undefined)
          .then(() => conflictRef.current ? undefined : onSaveRef.current({ ...latestDraft,
            ...(savedRevisionRef.current ? { revision: savedRevisionRef.current } : {}) }))
          .catch(() => undefined);
      }
    };
  }, [clearAutosaveTimer]);

  useEffect(() => {
    if (focusOnMount) textareaRef.current?.focus();
  }, [focusOnMount]);

  useEffect(() => {
    const page = draftRef.current.pages.find(
      (candidate) => candidate.id === selectedPageId,
    ) ?? draftRef.current.pages[0];
    pageNameRef.current = page.name;
    setPageName(page.name);
  }, [selectedPageId]);

  useEffect(() => {
    const keepWindowVisible = () => {
      const next = clampFloatingNotePosition(position, undefined, formRef.current);
      if (next.x === position.x && next.y === position.y) return;
      onPositionChange(next);
      onPositionCommit(next);
    };
    const viewport = window.visualViewport;
    window.addEventListener("resize", keepWindowVisible);
    viewport?.addEventListener?.("resize", keepWindowVisible);
    return () => {
      window.removeEventListener("resize", keepWindowVisible);
      viewport?.removeEventListener?.("resize", keepWindowVisible);
    };
  }, [onPositionChange, onPositionCommit, position]);

  const startDragging = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (event.button !== 0 || target.closest("button, input, textarea, select, a")) return;
    event.preventDefault();
    event.stopPropagation();
    onActivate();
    interactionCleanupRef.current?.();

    const pointerId = event.pointerId;
    const rect = formRef.current?.getBoundingClientRect();
    const hasMeasuredWindow = Boolean(rect?.width && rect?.height);
    const offsetX = event.clientX - (hasMeasuredWindow ? rect!.left : position.x);
    const offsetY = event.clientY - (hasMeasuredWindow ? rect!.top : position.y);
    let latestPosition = position;

    const cleanupDrag = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      document.documentElement.classList.remove("scoped-note-moving");
      if (interactionCleanupRef.current === cleanupDrag) {
        interactionCleanupRef.current = null;
      }
    };
    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      moveEvent.preventDefault();
      latestPosition = clampFloatingNotePosition({
        x: moveEvent.clientX - offsetX,
        y: moveEvent.clientY - offsetY,
      }, size, formRef.current);
      onPositionChange(latestPosition);
    };
    const handlePointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      cleanupDrag();
      onPositionCommit(latestPosition);
    };

    interactionCleanupRef.current = cleanupDrag;
    document.documentElement.classList.add("scoped-note-moving");
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
  }, [onActivate, onPositionChange, onPositionCommit, position, size]);

  const moveWithKeyboard = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    const direction = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const distance = event.shiftKey ? 32 : 12;
    const next = clampFloatingNotePosition({
      x: position.x + direction[0] * distance,
      y: position.y + direction[1] * distance,
    }, size, formRef.current);
    onActivate();
    onPositionChange(next);
    onPositionCommit(next);
  }, [onActivate, onPositionChange, onPositionCommit, position, size]);

  const commitResize = useCallback((
    candidate: FloatingNoteSize,
    corner: FloatingNoteResizeCorner,
  ) => {
    const next = resizeFloatingNoteFromCorner(position, size, candidate, corner);
    onActivate();
    onPositionChange(next.position);
    onSizeChange(next.size);
    onGeometryCommit(next);
  }, [
    onActivate,
    onPositionChange,
    onSizeChange,
    onGeometryCommit,
    position,
    size,
  ]);

  const applySizePreset = useCallback((preset: NoteSizePreset) => {
    // Size against the whole viewport before moving away from an edge.
    const nextSize = clampFloatingNoteSize(SCOPED_NOTE_SIZE_PRESETS[preset]);
    const nextPosition = clampFloatingNotePosition(position, nextSize);
    setLastSizePreset(preset);
    onActivate();
    onPositionChange(nextPosition);
    onSizeChange(nextSize);
    onGeometryCommit({ position: nextPosition, size: nextSize });
  }, [onActivate, onPositionChange, onSizeChange, onGeometryCommit, position]);

  const startResizing = useCallback((
    event: ReactPointerEvent<HTMLButtonElement>,
    corner: FloatingNoteResizeCorner,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    onActivate();
    interactionCleanupRef.current?.();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startPosition = position;
    const startSize = size;
    let latestGeometry = { position, size };

    const cleanupResize = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      document.documentElement.classList.remove(
        "scoped-note-resizing",
        `scoped-note-resizing-${corner}`,
      );
      if (interactionCleanupRef.current === cleanupResize) {
        interactionCleanupRef.current = null;
      }
    };
    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      moveEvent.preventDefault();
      const deltaX = moveEvent.clientX - startX;
      const deltaY = moveEvent.clientY - startY;
      latestGeometry = resizeFloatingNoteFromCorner(
        startPosition,
        startSize,
        {
          width: startSize.width + (corner.endsWith("left") ? -deltaX : deltaX),
          height: startSize.height + (corner.startsWith("top") ? -deltaY : deltaY),
        },
        corner,
      );
      onPositionChange(latestGeometry.position);
      onSizeChange(latestGeometry.size);
    };
    const handlePointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      cleanupResize();
      onGeometryCommit(latestGeometry);
    };

    interactionCleanupRef.current = cleanupResize;
    document.documentElement.classList.add(
      "scoped-note-resizing",
      `scoped-note-resizing-${corner}`,
    );
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
  }, [
    onActivate,
    onPositionChange,
    onSizeChange,
    onGeometryCommit,
    position,
    size,
  ]);

  const resizeWithKeyboard = useCallback((
    event: ReactKeyboardEvent<HTMLButtonElement>,
    corner: FloatingNoteResizeCorner,
  ) => {
    const step = event.shiftKey
      ? NOTE_WINDOW_KEYBOARD_LARGE_STEP
      : NOTE_WINDOW_KEYBOARD_STEP;
    let next: FloatingNoteSize | null = null;
    if (event.key === "ArrowLeft") {
      next = {
        ...size,
        width: size.width + (corner.endsWith("left") ? step : -step),
      };
    }
    if (event.key === "ArrowRight") {
      next = {
        ...size,
        width: size.width + (corner.endsWith("left") ? -step : step),
      };
    }
    if (event.key === "ArrowUp") {
      next = {
        ...size,
        height: size.height + (corner.startsWith("top") ? step : -step),
      };
    }
    if (event.key === "ArrowDown") {
      next = {
        ...size,
        height: size.height + (corner.startsWith("top") ? -step : step),
      };
    }
    if (event.key === "Home") {
      next = {
        width: MIN_SCOPED_NOTE_WINDOW_WIDTH,
        height: MIN_SCOPED_NOTE_WINDOW_HEIGHT,
      };
    }
    if (event.key === "End") {
      next = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      applySizePreset(defaultSize === "remember" ? "small" : defaultSize);
      return;
    }
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    commitResize(next, corner);
  }, [applySizePreset, commitResize, defaultSize, size]);

  const selectPage = useCallback((pageId: string) => {
    const current = commitPageName();
    const page = current.pages.find((candidate) => candidate.id === pageId);
    if (!page || page.id === selectedPageId) return;
    pageNameRef.current = page.name;
    setPageName(page.name);
    onSelectedPageChange(page.id);
  }, [commitPageName, onSelectedPageChange, selectedPageId]);

  const addPage = useCallback(() => {
    const current = commitPageName();
    if (current.pages.length >= MAX_SCOPED_NOTE_PAGES) return;
    const existingIds = new Set(current.pages.map((page) => page.id));
    let id = newPageId();
    while (existingIds.has(id)) id = newPageId();
    const existingNames = new Set(current.pages.map((page) => page.name));
    let number = current.pages.length + 1;
    while (existingNames.has(`Page ${number}`)) number += 1;
    const page: ScopedNotePage = { id, name: `Page ${number}`, content: "" };
    const next = { pages: [...current.pages, page] };
    draftRef.current = next;
    setDraft(next);
    scheduleSave(next);
    pageNameRef.current = page.name;
    setPageName(page.name);
    onSelectedPageChange(page.id);
    window.setTimeout(() => {
      pageNameInputRef.current?.focus();
      pageNameInputRef.current?.select();
    }, 0);
  }, [commitPageName, onSelectedPageChange, scheduleSave]);

  const deleteSelectedPage = useCallback(() => {
    const current = commitPageName();
    if (current.pages.length <= 1) return;
    const pageIndex = current.pages.findIndex((page) => page.id === selectedPageId);
    if (pageIndex < 0) return;
    const page = current.pages[pageIndex];
    if (
      page.content.trim()
      && !window.confirm(`Delete note page "${page.name}" and all of its text?`)
    ) return;
    const pages = current.pages.filter((candidate) => candidate.id !== page.id);
    const nextPage = pages[Math.min(pageIndex, pages.length - 1)];
    const next = { pages };
    draftRef.current = next;
    setDraft(next);
    scheduleSave(next);
    pageNameRef.current = nextPage.name;
    setPageName(nextPage.name);
    onSelectedPageChange(nextPage.id);
  }, [commitPageName, onSelectedPageChange, scheduleSave, selectedPageId]);

  const updatePageContent = useCallback((pageId: string, content: string) => {
    const current = draftRef.current;
    const next = {
      pages: current.pages.map((page) => (
        page.id === pageId ? { ...page, content } : page
      )),
    };
    draftRef.current = next;
    setDraft(next);
    scheduleSave(next);
  }, [scheduleSave]);
  const updateSelectedPageContent = useCallback((content: string) => {
    updatePageContent(selectedPageId, content);
  }, [selectedPageId, updatePageContent]);

  useImperativeHandle(ref, () => ({
    editPage: (pageId, edit) => {
      const page = draftRef.current.pages.find((candidate) => candidate.id === pageId);
      const content = page && !busyRef.current ? edit(page.content) : null;
      if (!page || content === null) return null;
      updatePageContent(pageId, content);
      if (pageId === selectedPageId && content.length > page.content.length) {
        window.requestAnimationFrame(() => {
          const textarea = textareaRef.current;
          if (textarea) textarea.scrollTop = textarea.scrollHeight;
        });
      }
      return draftRef.current;
    },
  }), [selectedPageId, updatePageContent]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void finish();
  };

  const editorStyle: CSSProperties = {
    left: position.x,
    top: position.y,
    width: size.width,
    height: size.height,
    zIndex: active ? 39 : 35,
  };

  const editor = (
    <form
      ref={formRef}
      className={[
        "title-sheet",
        "scoped-note-sheet",
        scope,
        "floating",
        active ? "active" : "",
        pinned ? "pinned" : "",
      ].filter(Boolean).join(" ")}
      style={editorStyle}
      role="dialog"
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-busy={saveState === "saving" || busy}
      data-editor-key={editorKey}
      data-pinned={pinned ? "true" : "false"}
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void finish();
          return;
        }
        event.stopPropagation();
      }}
      onKeyUp={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.stopPropagation();
        onActivate();
      }}
    >
      <header
        className="scoped-note-floating-header"
        tabIndex={0}
        aria-label={`Move ${scope} note window`}
        title="Drag this title strip to move the note. Arrow keys also move it."
        onPointerDown={startDragging}
        onKeyDown={moveWithKeyboard}
      >
        <div className="scoped-note-heading">
          <p className="eyebrow">{scope.toUpperCase()} NOTE</p>
          <h2 id={headingId}>{label}</h2>
        </div>
        <div className="scoped-note-window-controls">
          {pinned && (
            <span className="scoped-note-pinned-badge" aria-hidden="true">
              PINNED
            </span>
          )}
          <button
            type="button"
            className="scoped-note-window-control"
            aria-label="Refresh notes"
            title="Fetch the latest saved notes from Muxdeck"
            disabled={busy}
            onClick={() => void reloadLatest()}
          >
            <RefreshIcon />
          </button>
          <button
            type="button"
            className="scoped-note-window-control"
            aria-label={`${pinned ? "Unpin" : "Pin"} ${scope} note`}
            aria-pressed={pinned}
            title={pinned
              ? "Stop keeping this note open"
              : scope === "session"
                ? "Keep this note open while this session is active"
                : "Keep this note visible across session switches"}
            onClick={() => onPinnedChange(!pinned)}
          >
            <PinIcon filled={pinned} />
          </button>
          <button
            type="submit"
            className="scoped-note-window-control"
            aria-label="Save and close note"
            disabled={busy}
          >
            <CloseIcon />
          </button>
        </div>
      </header>

      <div className="scoped-note-size-toolbar" role="group" aria-label="Note window size">
        <div className="scoped-note-size-presets">
          {(Object.keys(SCOPED_NOTE_SIZE_PRESETS) as NoteSizePreset[]).map((preset) => (
            <button
              key={preset}
              type="button"
              className="scoped-note-page-control scoped-note-size-preset"
              aria-label={`Resize note to ${NOTE_SIZE_LABELS[preset]}`}
              aria-pressed={activeSizePreset === preset}
              title={`${NOTE_SIZE_LABELS[preset]} (${SCOPED_NOTE_SIZE_PRESETS[preset].width} × ${SCOPED_NOTE_SIZE_PRESETS[preset].height}), fitted to your screen`}
              disabled={busy}
              onClick={() => applySizePreset(preset)}
            >
              <span className="scoped-note-size-full">{NOTE_SIZE_LABELS[preset]}</span>
              <span className="scoped-note-size-short" aria-hidden="true">{NOTE_SIZE_LABELS[preset][0]}</span>
            </button>
          ))}
        </div>
        <label className="scoped-note-size-default" title="Opening size for all three note scopes in this browser. Last size remembers each note; new notes start Small. Already-open windows keep their layout on reload.">
          Default
          <select
            className="scoped-note-page-name scoped-note-default-size"
            aria-label="Default note opening size"
            value={defaultSize}
            disabled={busy}
            onChange={(event) => {
              if (validNoteDefaultSize(event.target.value)) onDefaultSizeChange(event.target.value);
            }}
          >
            <option value="remember">Last size</option>
            <option value="small">Small</option>
            <option value="medium">Medium</option>
            <option value="large">Large</option>
          </select>
        </label>
      </div>

      <p id={descriptionId} className="scoped-note-description">
        {scopeDescription(scope, scopeName)} Changes save automatically.
      </p>
      <nav className="scoped-note-page-toolbar" aria-label="Note pages">
        <button
          type="button"
          className="scoped-note-page-control"
          aria-label="Previous note page"
          title="Previous page"
          disabled={selectedIndex === 0 || busy}
          onClick={() => selectPage(draft.pages[selectedIndex - 1]?.id)}
        >
          <ArrowLeftIcon />
        </button>
        <input
          ref={pageNameInputRef}
          className="scoped-note-page-name"
          value={pageName}
          maxLength={MAX_SCOPED_NOTE_PAGE_NAME_LENGTH}
          aria-label="Page name"
          title="Name this page"
          disabled={busy}
          onChange={(event) => {
            pageNameRef.current = event.target.value;
            setPageName(event.target.value);
          }}
          onBlur={() => {
            if (!busyRef.current) commitPageName();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
        <span className="scoped-note-page-position" aria-label={`Page ${selectedIndex + 1} of ${draft.pages.length}`}>
          {selectedIndex + 1} / {draft.pages.length}
        </span>
        <button
          type="button"
          className="scoped-note-page-control"
          aria-label="Next note page"
          title="Next page"
          disabled={selectedIndex >= draft.pages.length - 1 || busy}
          onClick={() => selectPage(draft.pages[selectedIndex + 1]?.id)}
        >
          <ChevronRightIcon />
        </button>
        <button
          type="button"
          className="scoped-note-page-control"
          aria-label="Add note page"
          title="Add page"
          disabled={draft.pages.length >= MAX_SCOPED_NOTE_PAGES || busy}
          onClick={addPage}
        >
          <PlusIcon />
        </button>
        <button
          type="button"
          className="scoped-note-page-control scoped-note-page-list-toggle"
          aria-label={`${sidebarOpen ? "Hide" : "Show"} page sidebar`}
          aria-expanded={sidebarOpen}
          title={`${sidebarOpen ? "Hide" : "Show"} page list`}
          disabled={busy}
          onClick={() => onSidebarOpenChange(!sidebarOpen)}
        >
          <ListIcon />
          <span>Pages</span>
        </button>
        <button
          type="button"
          className="scoped-note-page-control danger"
          aria-label="Delete current note page"
          title={draft.pages.length === 1
            ? "A notebook must keep one page"
            : "Delete current page"}
          disabled={draft.pages.length === 1 || busy}
          onClick={deleteSelectedPage}
        >
          <TrashIcon />
        </button>
      </nav>

      <div className={`scoped-note-book ${sidebarOpen ? "sidebar-open" : ""}`}>
        {sidebarOpen && (
          <aside className="scoped-note-page-sidebar" aria-label="Notebook pages">
            <div className="scoped-note-page-sidebar-heading">
              <span>PAGES</span>
              <button
                type="button"
                aria-label="Add note page from sidebar"
                title="Add page"
                disabled={draft.pages.length >= MAX_SCOPED_NOTE_PAGES || busy}
                onClick={addPage}
              >
                <PlusIcon />
              </button>
            </div>
            <div className="scoped-note-page-list">
              {draft.pages.map((page, index) => (
                <button
                  key={page.id}
                  type="button"
                  className={page.id === selectedPage.id ? "active" : ""}
                  aria-current={page.id === selectedPage.id ? "page" : undefined}
                  disabled={busy}
                  onClick={() => selectPage(page.id)}
                  title={`${index + 1}. ${page.name}`}
                >
                  <span>{index + 1}</span>
                  <strong>{page.id === selectedPage.id ? pageName || page.name : page.name}</strong>
                  {page.content.trim() && <i aria-label="Has content" />}
                </button>
              ))}
            </div>
          </aside>
        )}
        <div className="scoped-note-page-canvas" onPaste={(event) => {
          const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
          if (!files.length) return;
          event.preventDefault(); event.stopPropagation();
          window.dispatchEvent(new CustomEvent("muxdeck:note-image-paste", {
            detail: { destination: { scope, target: identity, pageId: selectedPage.id }, files },
          }));
        }}>
          <label className="scoped-note-textarea-label" htmlFor={textareaId}>
            Note
          </label>
          <textarea
            ref={textareaRef}
            id={textareaId}
            value={selectedPage.content}
            disabled={busy}
            placeholder="Pin a reminder, command, handoff, or next step..."
            onChange={(event) => updateSelectedPageContent(event.target.value)}
          />
          <NoteClips destination={{ scope, target: identity, pageId: selectedPage.id }}
            sourceSessionName={sourceSessionName} workspaceId={workspaceId} />
        </div>
      </div>

      <div className="scoped-note-editor-meta">
        <span
          className={`scoped-note-save-state ${refreshError ? "error" : saveState}`}
          role="status"
          aria-live="polite"
        >
          {pendingAction === "refreshing" ? "Refreshing..."
            : refreshError ?? (saveState === "saved"
            ? "Saved"
            : saveState === "pending"
              ? "Waiting to save..."
              : saveState === "saving"
                ? "Saving..."
                : saveError || "Save failed")}
        </span>
        <span>{selectedPage.content.length.toLocaleString()} characters</span>
      </div>

      <div className="title-actions scoped-note-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={!selectedPage.content || busy}
          title="Clear this page's text; captures have their own delete actions"
          onClick={() => {
            updateSelectedPageContent("");
            textareaRef.current?.focus();
          }}
        >
          <TrashIcon /> Clear
        </button>
        {!saveConflict && saveState === "error" && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => void enqueueSave(draftRef.current, true)}
          >
            Retry
          </button>
        )}
        <button type="submit" className="primary-button" disabled={busy}>
          {pendingAction === "closing" ? "Saving..." : "Done"}
        </button>
      </div>
      {([
        "top-left",
        "top-right",
        "bottom-left",
        "bottom-right",
      ] as const).map((corner) => (
        <button
          key={corner}
          type="button"
          className={`scoped-note-resize-handle ${corner}`}
          aria-label={`Resize ${scope} note window from ${corner.replace("-", " ")} corner`}
          aria-description="Drag this corner while the opposite corner stays fixed. Arrow keys resize one dimension; Home minimizes, End maximizes, and Enter restores the default size (Small when remembering the last size)."
          title={`Drag the ${corner.replace("-", " ")} corner to resize. Arrow keys resize; Enter or double-click restores the default size.`}
          onPointerDown={(event) => startResizing(event, corner)}
          onDoubleClick={() => applySizePreset(defaultSize === "remember" ? "small" : defaultSize)}
          onKeyDown={(event) => resizeWithKeyboard(event, corner)}
        >
          <span aria-hidden="true" />
        </button>
      ))}
    </form>
  );

  return createPortal(editor, document.body);
}

export function ScopedStickyNotes({
  sessionName,
  workspaceId = null,
  workspaceName = null,
}: ScopedStickyNotesProps) {
  const desktop = useDesktopScopedNotes();
  const noteStorage = useNoteStorage(desktop);
  const focusNotesHost = useContext(FocusStickyNotesContext);
  const [defaultSize, setDefaultSize] = useNoteDefaultSize();
  const windowWorkspaceIdentity = noteWorkspaceIdentity(workspaceId, sessionName);
  const [common, setCommon] = useState<NoteSnapshot>({
    identity: "common",
    notebook: emptyNotebook(),
    loading: true,
    error: null,
  });
  const [workspace, setWorkspace] = useState<NoteSnapshot>({
    identity: workspaceId,
    notebook: emptyNotebook(),
    loading: Boolean(workspaceId),
    error: null,
  });
  const [session, setSession] = useState<NoteSnapshot>({
    identity: sessionName,
    notebook: emptyNotebook(),
    loading: true,
    error: null,
  });
  const [openEditors, setOpenEditors] = useState<OpenNoteEditor[]>([]);
  const [activeEditorKey, setActiveEditorKey] = useState<string | null>(null);
  const editorHandlesRef = useRef(new Map<string, NoteEditorHandle>());
  const selection = useTerminalSelection();
  const [addedScopes, setAddedScopes] = useState<{
    selection: TerminalSelection | null;
    scopes: Partial<Record<NoteScope, SelectionNoteStatus>>;
  }>({ selection: null, scopes: {} });
  const [addedSelection, setAddedSelection] = useState<AddedSelection | null>(null);
  const dismissAddedSelection = useCallback(() => setAddedSelection(null), []);
  const previousWindowWorkspaceRef = useRef(windowWorkspaceIdentity);
  const previousSessionNameRef = useRef(sessionName);
  const restoredWorkspaceRef = useRef<string | null>(null);
  const restoredSessionRef = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getCommonNotebook(controller.signal).then((notebook) => {
      if (!controller.signal.aborted) {
        setCommon({ identity: "common", notebook, loading: false, error: null });
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setCommon({
          identity: "common",
          notebook: emptyNotebook(),
          loading: false,
          error: errorMessage(error, "Unable to load the common note."),
        });
      }
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (previousWindowWorkspaceRef.current === windowWorkspaceIdentity) return;
    setOpenEditors([]);
    setActiveEditorKey(null);
    restoredWorkspaceRef.current = null;
    restoredSessionRef.current = null;
    previousWindowWorkspaceRef.current = windowWorkspaceIdentity;
  }, [windowWorkspaceIdentity]);

  useEffect(() => {
    setWorkspace({
      identity: workspaceId,
      notebook: emptyNotebook(),
      loading: Boolean(workspaceId),
      error: null,
    });
    if (!workspaceId) return;
    const controller = new AbortController();
    void getWorkspaceNotebook(workspaceId, controller.signal).then((notebook) => {
      if (!controller.signal.aborted) {
        setWorkspace({ identity: workspaceId, notebook, loading: false, error: null });
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setWorkspace({
          identity: workspaceId,
          notebook: emptyNotebook(),
          loading: false,
          error: errorMessage(error, "Unable to load the workspace note."),
        });
      }
    });
    return () => controller.abort();
  }, [workspaceId]);

  useEffect(() => {
    if (previousSessionNameRef.current === sessionName) return;
    setOpenEditors((current) => current.filter((editor) => {
      const keepVisible = editor.pinned
        && (
          editor.scope === "common"
          || (editor.scope === "workspace" && editor.identity === workspaceId)
        );
      if (keepVisible) return true;

      const reopenWithSession = editor.scope === "session"
        && editor.pinned;
      writeNoteWindowPreference(editor.key, {
        open: reopenWithSession,
        floating: true,
        pinned: reopenWithSession,
        position: editor.position,
        size: editor.size,
        selectedPageId: editor.selectedPageId,
        sidebarOpen: editor.sidebarOpen,
      });
      return false;
    }));
    previousSessionNameRef.current = sessionName;
  }, [sessionName, workspaceId]);

  useEffect(() => {
    setSession({
      identity: sessionName,
      notebook: emptyNotebook(),
      loading: true,
      error: null,
    });
    const controller = new AbortController();
    void getSessionNotebook(sessionName, controller.signal).then((notebook) => {
      if (!controller.signal.aborted) {
        setSession({ identity: sessionName, notebook, loading: false, error: null });
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setSession({
          identity: sessionName,
          notebook: emptyNotebook(),
          loading: false,
          error: errorMessage(error, "Unable to load the session note."),
        });
      }
    });
    return () => controller.abort();
  }, [sessionName]);

  useEffect(() => {
    if (desktop) return;
    setOpenEditors([]);
    setActiveEditorKey(null);
    restoredWorkspaceRef.current = null;
    restoredSessionRef.current = null;
  }, [desktop]);

  useEffect(() => {
    if (
      activeEditorKey
      && openEditors.some((editor) => editor.key === activeEditorKey)
    ) return;
    setActiveEditorKey(openEditors.at(-1)?.key ?? null);
  }, [activeEditorKey, openEditors]);

  const saveNote = async (
    scope: NoteScope,
    identity: string,
    notebook: ScopedNoteNotebook,
  ) => {
    if (scope === "common") {
      const saved = await replaceCommonNotebook(notebook);
      setCommon({ identity: "common", notebook: saved, loading: false, error: null });
      return saved;
    }
    if (scope === "workspace") {
      const saved = await replaceWorkspaceNotebook(identity, notebook);
      if (workspaceId === identity) {
        setWorkspace({ identity, notebook: saved, loading: false, error: null });
      }
      return saved;
    }
    const saved = await replaceSessionNotebook(identity, notebook);
    if (sessionName === identity) {
      setSession({ identity, notebook: saved, loading: false, error: null });
    }
    return saved;
  };

  const showNote = (scope: NoteScope, identity: string, notebook: ScopedNoteNotebook) => {
    const snapshot = { identity, notebook, loading: false, error: null };
    if (scope === "common") setCommon(snapshot);
    else if (scope === "workspace") setWorkspace((current) => current.identity === identity ? snapshot : current);
    else setSession((current) => current.identity === identity ? snapshot : current);
  };

  const readNote = (scope: NoteScope, identity: string, signal?: AbortSignal) => (
    scope === "common" ? getCommonNotebook(signal)
      : scope === "workspace" ? getWorkspaceNotebook(identity, signal) : getSessionNotebook(identity, signal)
  );

  const reloadNote = async (scope: NoteScope, identity: string, signal: AbortSignal) => {
    const saved = await readNote(scope, identity, signal);
    if (!signal.aborted) showNote(scope, identity, saved);
    return saved;
  };

  const currentWorkspace: NoteSnapshot = workspace.identity === workspaceId
    ? workspace
    : {
        identity: workspaceId,
        notebook: emptyNotebook(),
        loading: Boolean(workspaceId),
        error: null,
      };
  const currentSession: NoteSnapshot = session.identity === sessionName
    ? session
    : {
        identity: sessionName,
        notebook: emptyNotebook(),
        loading: true,
        error: null,
      };

  const openEditor = useCallback((scope: NoteScope, restoreOnly = false, requestedPageId?: string) => {
    if (!desktop) return;
    const identity = scope === "common"
      ? "common"
      : scope === "workspace"
        ? workspaceId
        : sessionName;
    const snapshot = scope === "common"
      ? common
      : scope === "workspace"
        ? currentWorkspace
        : currentSession;
    if (!identity || snapshot.loading || snapshot.error) return;

    const legacyKey = noteEditorKey(scope, identity);
    const key = noteWindowKey(windowWorkspaceIdentity, scope, identity);
    const preference = readNoteWindowPreference(key, legacyKey);
    if (restoreOnly && !preference.open) return;
    const size = preferredFloatingNoteSize(preference, restoreOnly ? "remember" : defaultSize);
    const position = preferredFloatingNotePosition(scope, preference, size);
    const selectedPageId = snapshot.notebook.pages.find((page) => page.id === requestedPageId)?.id ?? snapshot.notebook.pages[0].id;
    writeNoteWindowPreference(key, {
      open: true,
      floating: true,
      pinned: preference.pinned,
      position,
      size,
      selectedPageId,
      sidebarOpen: true,
    });
    const editor: OpenNoteEditor = {
      key,
      scope,
      identity,
      scopeName: scope === "common"
        ? "Every workspace"
        : scope === "workspace"
          ? workspaceName?.trim() || "This workspace"
          : sessionName,
      notebook: snapshot.notebook,
      pinned: preference.pinned,
      position,
      size,
      focusOnMount: !restoreOnly,
      selectedPageId,
      sidebarOpen: true,
    };
    setOpenEditors((current) => (
      current.some((candidate) => candidate.key === key)
        ? requestedPageId ? current.map((candidate) => candidate.key === key
          ? { ...candidate, selectedPageId, sidebarOpen: true } : candidate) : current
        : [...current, editor]
    ));
    if (!restoreOnly) setActiveEditorKey(key);
  }, [
    common,
    currentSession,
    currentWorkspace,
    defaultSize,
    desktop,
    sessionName,
    windowWorkspaceIdentity,
    workspaceId,
    workspaceName,
  ]);

  useEffect(() => {
    if (!desktop) return;
    if (restoredWorkspaceRef.current === windowWorkspaceIdentity) return;
    if (common.loading || currentWorkspace.loading) return;
    restoredWorkspaceRef.current = windowWorkspaceIdentity;
    openEditor("common", true);
    openEditor("workspace", true);
  }, [
    common.loading,
    currentWorkspace.loading,
    desktop,
    openEditor,
    windowWorkspaceIdentity,
  ]);

  useEffect(() => {
    if (!desktop || currentSession.loading) return;
    const restoreKey = `${windowWorkspaceIdentity}:${sessionName}`;
    if (restoredSessionRef.current === restoreKey) return;
    restoredSessionRef.current = restoreKey;
    openEditor("session", true);
  }, [
    currentSession.loading,
    desktop,
    openEditor,
    sessionName,
    windowWorkspaceIdentity,
  ]);

  const identityForScope = (scope: NoteScope) => (
    scope === "common" ? "common" : scope === "workspace" ? workspaceId : sessionName
  );

  const editorForScope = (scope: NoteScope): OpenNoteEditor | undefined => {
    const identity = identityForScope(scope);
    if (!identity) return undefined;
    return openEditors.find((editor) => (
      editor.key === noteWindowKey(windowWorkspaceIdentity, scope, identity)
    ));
  };

  const bringEditorToFront = useCallback((key: string) => {
    setActiveEditorKey(key);
  }, []);

  const closeEditor = useCallback((editor: OpenNoteEditor) => {
    writeNoteWindowPreference(editor.key, {
      open: false,
      floating: true,
      pinned: false,
      position: editor.position,
      size: editor.size,
      selectedPageId: editor.selectedPageId,
      sidebarOpen: editor.sidebarOpen,
    });
    setOpenEditors((current) => current.filter((candidate) => (
      candidate.key !== editor.key
    )));
  }, []);

  const commonEditor = editorForScope("common");
  const workspaceEditor = editorForScope("workspace");
  const sessionEditor = editorForScope("session");

  const markAdded = (source: TerminalSelection, scope: NoteScope, status?: SelectionNoteStatus) => {
    setAddedScopes((current) => ({
      selection: source,
      scopes: { ...(current.selection === source ? current.scopes : {}), [scope]: status },
    }));
  };

  /** Note that a selection goes to. A pane board shows one session's card but selects in any. */
  const selectionTarget = (scope: NoteScope, source: TerminalSelection) => {
    const identity = scope === "session" ? source.session ?? sessionName : identityForScope(scope);
    const noteName = scope === "session" && identity !== sessionName
      ? `session note of ${identity}`
      : `${scope} note`;
    return { identity, noteName };
  };

  /** The window that has a note open, with the page it shows. */
  const openWindow = (scope: NoteScope, identity: string) => {
    const editor = openEditors.find((candidate) => candidate.scope === scope && candidate.identity === identity);
    const handle = editor && editorHandlesRef.current.get(editor.key);
    return handle ? { handle, pageId: editor.selectedPageId } : null;
  };

  /** Sends the selection to the page that the note shows or last received something on. */
  const addSelection = async (scope: NoteScope) => {
    if (!selection) return;
    const { identity, noteName } = selectionTarget(scope, selection);
    if (!identity) return;
    const { text } = selection;
    markAdded(selection, scope, "adding");
    try {
      const opened = openWindow(scope, identity);
      let pageId = opened?.pageId ?? rememberedCapturePage(scope, identity) ?? undefined;
      let notebook: ScopedNoteNotebook | null;
      if (opened) {
        notebook = opened.handle.editPage(opened.pageId, (content) => appendNoteText(content, text));
        if (!notebook) throw new Error("This note is busy. Try again in a moment.");
      } else {
        const saved = await appendToNotebook(scope, identity, text, pageId).catch((error: unknown) => {
          // The page can be gone. Then the text goes to the first one.
          if (!pageId || !(error instanceof ApiRequestError) || error.status !== 400) throw error;
          return appendToNotebook(scope, identity, text);
        });
        ({ notebook, pageId } = saved);
        showNote(scope, identity, notebook);
        rememberCapturePage({ scope, target: identity, pageId: saved.pageId });
      }
      markAdded(selection, scope, "added");
      setAddedSelection({
        scope, identity, noteName, selection, pageId,
        pageName: notebook.pages.length > 1
          ? notebook.pages.find((page) => page.id === pageId)?.name
          : undefined,
      });
    } catch (error) {
      markAdded(selection, scope);
      setAddedSelection({
        scope, identity, noteName, selection,
        error: errorMessage(error, `Unable to add the selection to the ${noteName}.`),
      });
    }
  };

  const undoAddedSelection = async (added: AddedSelection) => {
    const { scope, identity, pageId, selection: source } = added;
    const remove = (content: string) => removeNoteText(content, source.text);
    try {
      const opened = openWindow(scope, identity);
      let removed = false;
      if (opened) {
        removed = Boolean(pageId && opened.handle.editPage(pageId, remove));
      } else {
        const notebook = await readNote(scope, identity);
        const pages = notebook.pages.map((page) => {
          const content = page.id === pageId ? remove(page.content) : null;
          removed ||= content !== null;
          return content === null ? page : { ...page, content };
        });
        if (removed) await saveNote(scope, identity, { ...notebook, pages });
      }
      if (!removed) throw new Error("The text was changed in the note. Open the note to remove it.");
      markAdded(source, scope);
      setAddedSelection(null);
    } catch (error) {
      setAddedSelection({ ...added, error: errorMessage(error, "Unable to take the text out of the note.") });
    }
  };

  const addSelectionButton = (scope: NoteScope) => selection && (
    <AddSelectionButton
      scope={scope}
      noteName={selectionTarget(scope, selection).noteName}
      text={selection.text}
      status={addedScopes.selection === selection ? addedScopes.scopes[scope] : undefined}
      onAdd={() => void addSelection(scope)}
    />
  );

  useEffect(() => {
    const handle = (event: Event) => {
      const destination = (event as CustomEvent<NoteCaptureDestination>).detail;
      const expected = destination.scope === "common" ? "common" : destination.scope === "workspace" ? workspaceId : sessionName;
      if (destination.target === expected) openEditor(destination.scope, false, destination.pageId);
    };
    window.addEventListener(NOTE_CAPTURE_OPEN, handle);
    return () => window.removeEventListener(NOTE_CAPTURE_OPEN, handle);
  }, [openEditor, sessionName, workspaceId]);

  useEffect(() => {
    if (!focusNotesHost) return;
    const frame = window.requestAnimationFrame(() => {
      const target = focusNotesHost.querySelector<HTMLButtonElement>("button:not(:disabled)");
      (target ?? focusNotesHost).focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusNotesHost]);

  const cards = (
      <section className="scoped-sticky-notes" aria-label="Sticky notes">
        <span className="scoped-sticky-notes-label" aria-hidden="true">NOTES</span>
        <StickyNoteCard
          scope="common"
          snapshot={common}
          addSelection={addSelectionButton("common")}
          captureUsage={noteStorage.storage?.summary.targets[JSON.stringify(["common", "common"])]}
          open={Boolean(commonEditor)}
          pinned={commonEditor?.pinned ?? false}
          onToggle={() => commonEditor
            ? closeEditor(commonEditor)
            : openEditor("common")}
        />
        <StickyNoteCard
          scope="workspace"
          snapshot={currentWorkspace}
          addSelection={addSelectionButton("workspace")}
          captureUsage={noteStorage.storage?.summary.targets[JSON.stringify(["workspace", workspaceId])]}
          disabledReason={workspaceId ? undefined : "Save workspace first"}
          open={Boolean(workspaceEditor)}
          pinned={workspaceEditor?.pinned ?? false}
          onToggle={() => workspaceEditor
            ? closeEditor(workspaceEditor)
            : openEditor("workspace")}
        />
        <StickyNoteCard
          scope="session"
          snapshot={currentSession}
          addSelection={addSelectionButton("session")}
          captureUsage={noteStorage.storage?.summary.targets[JSON.stringify(["session", sessionName])]}
          open={Boolean(sessionEditor)}
          pinned={sessionEditor?.pinned ?? false}
          onToggle={() => sessionEditor
            ? closeEditor(sessionEditor)
            : openEditor("session")}
        />
        <NoteStorageButton storage={noteStorage.storage} error={noteStorage.error} />
      </section>
  );

  return (
    <>
      {desktop && focusNotesHost ? createPortal(cards, focusNotesHost) : cards}
      {addedSelection && (
        <SelectionNoteToast
          notice={addedSelection}
          onOpen={desktop && addedSelection.pageId && addedSelection.identity === identityForScope(addedSelection.scope)
            ? () => {
              openEditor(addedSelection.scope, false, addedSelection.pageId);
              setAddedSelection(null);
            }
            : undefined}
          onUndo={addedSelection.pageId ? () => void undoAddedSelection(addedSelection) : undefined}
          onDismiss={dismissAddedSelection}
        />
      )}
      {desktop && openEditors.map((editor) => (
        <StickyNoteEditor
          key={editor.key}
          ref={(handle) => {
            if (handle) editorHandlesRef.current.set(editor.key, handle);
            else editorHandlesRef.current.delete(editor.key);
          }}
          editorKey={editor.key}
          scope={editor.scope}
          scopeName={editor.scopeName}
          identity={editor.identity}
          sourceSessionName={sessionName}
          workspaceId={workspaceId}
          notebook={editor.notebook}
          pinned={editor.pinned}
          position={editor.position}
          size={editor.size}
          focusOnMount={editor.focusOnMount}
          active={activeEditorKey === editor.key}
          selectedPageId={editor.selectedPageId}
          sidebarOpen={editor.sidebarOpen}
          defaultSize={defaultSize}
          onDefaultSizeChange={setDefaultSize}
          onSave={(notebook) => saveNote(editor.scope, editor.identity, notebook)}
          onReload={(signal) => reloadNote(editor.scope, editor.identity, signal)}
          onClose={() => closeEditor(editor)}
          onPinnedChange={(pinned) => {
            writeNoteWindowPreference(editor.key, {
              open: true,
              floating: true,
              pinned,
              position: editor.position,
              size: editor.size,
              selectedPageId: editor.selectedPageId,
              sidebarOpen: editor.sidebarOpen,
            });
            setOpenEditors((current) => current.map((candidate) => (
              candidate.key === editor.key ? { ...candidate, pinned } : candidate
            )));
            bringEditorToFront(editor.key);
          }}
          onPositionChange={(position) => {
            setOpenEditors((current) => current.map((candidate) => (
              candidate.key === editor.key ? { ...candidate, position } : candidate
            )));
          }}
          onPositionCommit={(position) => {
            writeNoteWindowPreference(editor.key, {
              open: true,
              floating: true,
              pinned: editor.pinned,
              position,
              size: editor.size,
              selectedPageId: editor.selectedPageId,
              sidebarOpen: editor.sidebarOpen,
            });
          }}
          onSizeChange={(size) => {
            setOpenEditors((current) => current.map((candidate) => (
              candidate.key === editor.key ? { ...candidate, size } : candidate
            )));
          }}
          onGeometryCommit={({ position, size }) => {
            writeNoteWindowPreference(editor.key, {
              open: true,
              floating: true,
              pinned: editor.pinned,
              position,
              size,
              selectedPageId: editor.selectedPageId,
              sidebarOpen: editor.sidebarOpen,
            });
          }}
          onSelectedPageChange={(selectedPageId) => {
            writeNoteWindowPreference(editor.key, {
              open: true,
              floating: true,
              pinned: editor.pinned,
              position: editor.position,
              size: editor.size,
              selectedPageId,
              sidebarOpen: editor.sidebarOpen,
            });
            setOpenEditors((current) => current.map((candidate) => (
              candidate.key === editor.key
                ? { ...candidate, selectedPageId }
                : candidate
            )));
          }}
          onSidebarOpenChange={(sidebarOpen) => {
            writeNoteWindowPreference(editor.key, {
              open: true,
              floating: true,
              pinned: editor.pinned,
              position: editor.position,
              size: editor.size,
              selectedPageId: editor.selectedPageId,
              sidebarOpen,
            });
            setOpenEditors((current) => current.map((candidate) => (
              candidate.key === editor.key ? { ...candidate, sidebarOpen } : candidate
            )));
            bringEditorToFront(editor.key);
          }}
          onActivate={() => bringEditorToFront(editor.key)}
        />
      ))}
    </>
  );
}
