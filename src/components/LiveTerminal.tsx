import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { terminalWebSocketUrl, type WorkspaceViewIdentity } from "../api";
import { attachCodexComposerTheme } from "../codexComposerTheme";
import { stripCopilotCopyBorder } from "../copilotClipboard";
import { attachCopilotPromptTheme } from "../copilotPromptTheme";
import { attachOmpPromptTheme } from "../ompPromptTheme";
import {
  desktopAttachmentsAvailable,
  MAX_ATTACHMENT_UPLOAD_BATCH,
  transferHasFiles,
  type SessionAttachmentUploader,
} from "../attachments";
import { CloseIcon, AttachmentIcon } from "../icons";
import { HistoryTyping } from "../historyTyping";
import type { TerminalSubmissionTerminator } from "../terminalInput";
import { TerminalFileLinkProvider } from "../terminalFileLinks";
import { captureTerminal, type TerminalCaptureSnapshot } from "../terminalCapture";
import type { TerminalRowTheme } from "../terminalRowTheme";
import { publishTerminalSelection } from "../terminalSelection";
import { selectionNoteText } from "../terminalSelectionText";
import { TERMINAL_PALETTE_THEMES, type TerminalThemeMode } from "../terminalTheme";
import { useOptionalTheme } from "../theme";
import type { ConnectionState } from "../types";
import type { ApplicationScrollProfile } from "../agentScrollPreferences";
import type { SessionKind } from "../sessionDashboardModel";

/** `settle` leaves history only at its bottom, before typing into the terminal. */
export type TerminalHistoryAction = "page-up" | "page-down" | "line-up" | "line-down" | "settle" | "exit";
export type TerminalHistoryResult = "accepted" | "rejected" | "disconnected";
export interface ApplicationScrollResult {
  status: "accepted" | "rejected" | "disconnected";
  paneId?: string;
  message?: string;
}

/** Where a submission left the text that was on screen. */
export type TerminalPlace = "kept" | "lost" | "disconnected";
export interface TerminalSubmission {
  accepted: Promise<boolean>;
  place: Promise<TerminalPlace>;
  /** The terminal shows no new output until this is called. */
  resume: () => void;
}

export interface LiveTerminalHandle {
  capture: () => Promise<TerminalCaptureSnapshot>;
  send: (data: string) => boolean;
  paste: (data: string) => boolean;
  submit: (data: string, terminator: TerminalSubmissionTerminator) => Promise<boolean>;
  /** Sends like `submit`, but leaves the terminal where the user is reading. */
  submitKeepingPlace: (data: string, terminator: TerminalSubmissionTerminator) => TerminalSubmission;
  focus: () => void;
  redraw: () => boolean;
  navigateHistory: (action: TerminalHistoryAction) => boolean;
  scrollApplication: (direction: "up" | "down" | "live", profile: ApplicationScrollProfile, paneId?: string) => Promise<ApplicationScrollResult>;
  jumpToLive: () => void;
}

interface LiveTerminalProps {
  session: string;
  identity?: string;
  viewer?: WorkspaceViewIdentity;
  onViewEvicted?: () => void;
  elementId?: string;
  ignoreSize: boolean;
  browserCopyMode?: boolean;
  onCopyModeScroll?: (direction: "up" | "down") => Promise<boolean>;
  layoutSuspended?: boolean;
  layoutRefreshToken?: string;
  theme: TerminalThemeMode;
  agentKind?: SessionKind;
  /** Session whose note takes text selected here. Not set for utility shells. */
  noteSession?: string;
  onUploadAttachment?: SessionAttachmentUploader;
  onOpenFilePath?: (path: string) => void;
  onStateChange: (state: ConnectionState) => void;
  onPaneChange: (paneId: string | null) => void;
  /** `inHistory` tells whether an accepted action left the pane showing tmux history. */
  onHistoryNavigation?: (
    action: TerminalHistoryAction, result: TerminalHistoryResult, inHistory?: boolean,
  ) => void;
  /**
   * Takes text typed while the pane shows tmux history, which would otherwise
   * run copy-mode commands. The keyboard focus has to move before it returns.
   * Returns false if it has nowhere to put the text.
   */
  onHistoryInput?: (text: string, continuing: boolean) => boolean;
  /** Receives the selected text, cleaned for a note. */
  onSelectionChange?: (text: string) => void;
}

interface TerminalAttachmentFeedback {
  tone: "success" | "error";
  title: string;
  detail: string;
  terminalText?: string;
  retry?: boolean;
}

const encoder = new TextEncoder();
const ANTIGRAVITY_INITIAL_PAINT_MS = 200;
const SUBMISSION_TIMEOUT_MS = 5_000;
// The server gives up after about 7 seconds.
const PLACE_TIMEOUT_MS = 9_000;
let submissionCounter = 0;

function isMacBrowser(): boolean {
  return ["Macintosh", "MacIntel", "MacPPC", "Mac68K"].includes(navigator.platform);
}

function hasTerminalLinkModifier(event: MouseEvent, macBrowser: boolean): boolean {
  return macBrowser ? event.metaKey : event.ctrlKey;
}

function openTerminalWebLink(uri: string): void {
  try {
    const url = new URL(uri);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    window.open(url.href, "_blank", "noopener,noreferrer");
  } catch {
    // Terminal output is untrusted; malformed links stay inert.
  }
}

/** Copies an event for xterm's text selection, holding down `modifier` if there is one. */
function copyMouseEvent(event: MouseEvent, modifier: "altKey" | "shiftKey" | null): MouseEvent {
  return new MouseEvent(event.type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: event.view,
    detail: event.detail,
    screenX: event.screenX,
    screenY: event.screenY,
    clientX: event.clientX,
    clientY: event.clientY,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey || modifier === "shiftKey",
    altKey: event.altKey || modifier === "altKey",
    metaKey: event.metaKey,
    button: event.button,
    buttons: event.buttons,
    relatedTarget: event.relatedTarget,
  });
}

function nextSubmissionId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  submissionCounter += 1;
  return `${Date.now()}-${submissionCounter}`;
}

export const LiveTerminal = forwardRef<LiveTerminalHandle, LiveTerminalProps>(
  function LiveTerminal({
    session,
    identity,
    viewer,
    onViewEvicted,
    elementId = "muxdeck-active-console",
    ignoreSize,
    browserCopyMode = false,
    onCopyModeScroll,
    layoutSuspended = false,
    layoutRefreshToken = "default",
    theme,
    agentKind,
    noteSession,
    onUploadAttachment,
    onOpenFilePath,
    onStateChange,
    onPaneChange,
    onHistoryNavigation,
    onHistoryInput,
    onSelectionChange,
  }, ref) {
    const themeContext = useOptionalTheme();
    const palette = themeContext?.theme === theme
      ? themeContext.palette
      : theme === "dark" ? "muxdeck" : "paper";
    const terminalTheme = TERMINAL_PALETTE_THEMES[palette];
    const hostRef = useRef<HTMLDivElement>(null);
    const terminalRef = useRef<Terminal | null>(null);
    const selectionCallbackRef = useRef(onSelectionChange);
    selectionCallbackRef.current = onSelectionChange;
    const agentKindRef = useRef(agentKind);
    agentKindRef.current = agentKind;
    const noteSessionRef = useRef(noteSession);
    noteSessionRef.current = noteSession;
    const promptThemeRef = useRef<TerminalRowTheme | null>(null);
    const socketRef = useRef<WebSocket | null>(null);
    const onViewEvictedRef = useRef(onViewEvicted);
    onViewEvictedRef.current = onViewEvicted;
    const viewId = viewer?.id;
    const viewScope = viewer?.scope;
    const viewGroup = viewer?.group;
    const applicationScrollRequestsRef = useRef(new Map<string, {
      socket: WebSocket;
      resolve: (result: ApplicationScrollResult) => void;
      timer: number;
    }>());
    const historyNavigationRef = useRef(onHistoryNavigation);
    const historyRequestsRef = useRef(new Map<WebSocket, Array<{
      action: TerminalHistoryAction;
      onResult: LiveTerminalProps["onHistoryNavigation"];
    }>>());
    useLayoutEffect(() => {
      historyNavigationRef.current = onHistoryNavigation;
    }, [onHistoryNavigation]);
    const historyInputRef = useRef(onHistoryInput);
    historyInputRef.current = onHistoryInput;
    const historyTypingRef = useRef<HistoryTyping | null>(null);
    const requestHistory = useCallback((
      action: TerminalHistoryAction, onResult: LiveTerminalProps["onHistoryNavigation"],
    ) => {
      const socket = socketRef.current;
      if (socket?.readyState !== WebSocket.OPEN) return false;
      const requests = historyRequestsRef.current.get(socket) ?? [];
      // The server replies in request order. Capture the callback now so an
      // ACK cannot update a different session after the view switches.
      requests.push({ action, onResult });
      historyRequestsRef.current.set(socket, requests);
      try {
        socket.send(JSON.stringify({ type: "history", action }));
        return true;
      } catch {
        requests.pop();
        if (requests.length === 0) historyRequestsRef.current.delete(socket);
        return false;
      }
    }, []);
    const browserCopyModeRef = useRef(browserCopyMode);
    const copyModeScrollRef = useRef(onCopyModeScroll);
    copyModeScrollRef.current = onCopyModeScroll;
    const openFilePathRef = useRef(onOpenFilePath);
    const copySelectionActiveRef = useRef(false);
    const copyWheelRemainderRef = useRef(0);
    const layoutSuspendedRef = useRef(layoutSuspended);
    const scheduleFitAndResizeRef = useRef<(() => void) | null>(null);
    const redrawRef = useRef<(() => boolean) | null>(null);
    const attachmentUploadControllersRef = useRef(new Set<AbortController>());
    const attachmentUploadPendingRef = useRef(false);
    const attachmentDragDepthRef = useRef(0);
    const attachmentUploadGenerationRef = useRef(0);
    const attachmentFeedbackTimerRef = useRef<number | undefined>(undefined);
    const submitRef = useRef<(
      data: string,
      terminator: TerminalSubmissionTerminator,
    ) => Promise<boolean>>(
      async () => false,
    );
    const submitKeepingPlaceRef = useRef<LiveTerminalHandle["submitKeepingPlace"]>(
      () => ({ accepted: Promise.resolve(false), place: Promise.resolve("disconnected"), resume: () => {} }),
    );
    const [keepingPlace, setKeepingPlace] = useState(false);
    const [awayFromLive, setAwayFromLive] = useState(false);
    const [attachmentDragActive, setAttachmentDragActive] = useState(false);
    const [attachmentUploadPending, setAttachmentUploadPending] = useState(false);
    const [attachmentFeedback, setAttachmentFeedback] = useState<TerminalAttachmentFeedback | null>(null);

    const clearAttachmentFeedback = () => {
      window.clearTimeout(attachmentFeedbackTimerRef.current);
      attachmentFeedbackTimerRef.current = undefined;
      setAttachmentFeedback(null);
    };

    const showAttachmentFeedback = (
      feedback: TerminalAttachmentFeedback,
      dismissAfter = 0,
    ) => {
      window.clearTimeout(attachmentFeedbackTimerRef.current);
      setAttachmentFeedback(feedback);
      attachmentFeedbackTimerRef.current = dismissAfter > 0
        ? window.setTimeout(() => {
          attachmentFeedbackTimerRef.current = undefined;
          setAttachmentFeedback(null);
        }, dismissAfter)
        : undefined;
    };

    const canHandleTerminalAttachmentDrop = () => (
      Boolean(onUploadAttachment)
      && desktopAttachmentsAvailable()
    );

    const uploadAttachmentsIntoTerminal = async (files: File[]) => {
      const uploader = onUploadAttachment;
      if (!uploader || attachmentUploadPendingRef.current || !desktopAttachmentsAvailable()) return;
      if (socketRef.current?.readyState !== WebSocket.OPEN) {
        showAttachmentFeedback({
          tone: "error",
          title: "Terminal is not live",
          detail: "Reconnect before dropping an attachment into terminal input.",
        });
        return;
      }

      if (files.length === 0) {
        showAttachmentFeedback({
          tone: "error",
          title: "No file attached",
          detail: "Drop at least one file into the terminal.",
        });
        return;
      }

      const selected = files.slice(0, MAX_ATTACHMENT_UPLOAD_BATCH);
      const ignoredCount = files.length - selected.length;
      const controller = new AbortController();
      const generation = attachmentUploadGenerationRef.current;
      attachmentUploadControllersRef.current.add(controller);
      attachmentUploadPendingRef.current = true;
      setAttachmentUploadPending(true);
      clearAttachmentFeedback();

      const completed = await Promise.all(selected.map(async (file) => {
        try {
          return { file, uploaded: await uploader(file, controller.signal) };
        } catch (error) {
          return { file, error };
        }
      }));
      attachmentUploadControllersRef.current.delete(controller);
      if (controller.signal.aborted || generation !== attachmentUploadGenerationRef.current) return;

      const successful = completed.filter((result) => "uploaded" in result) as Array<{
        file: File;
        uploaded: Awaited<ReturnType<SessionAttachmentUploader>>;
      }>;
      const failed = completed.filter((result) => "error" in result) as Array<{
        file: File;
        error: unknown;
      }>;
      if (successful.length === 0) {
        attachmentUploadPendingRef.current = false;
        setAttachmentUploadPending(false);
        const firstError = failed[0]?.error;
        showAttachmentFeedback({
          tone: "error",
          title: "File upload failed",
          detail: firstError instanceof Error
            ? firstError.message
            : `Unable to upload ${failed[0]?.file.name || "the file"}.`,
        });
        return;
      }

      const terminalText = successful
        .map(({ uploaded }) => uploaded.terminalText || uploaded.path)
        .join(" ");
      const accepted = await submitRef.current(`${terminalText} `, "none");
      if (controller.signal.aborted || generation !== attachmentUploadGenerationRef.current) return;
      attachmentUploadPendingRef.current = false;
      setAttachmentUploadPending(false);

      if (!accepted) {
        showAttachmentFeedback({
          tone: "error",
          title: successful.length === 1 ? "File uploaded" : "Files uploaded",
          detail: "The terminal disconnected before the path was pasted. Reconnect, then paste again.",
          terminalText,
          retry: true,
        });
        return;
      }

      terminalRef.current?.focus();
      const ignoredDetail = ignoredCount > 0
        ? ` ${ignoredCount} other ${ignoredCount === 1 ? "file was" : "files were"} ignored.`
        : "";
      if (failed.length > 0) {
        const firstError = failed[0].error;
        showAttachmentFeedback({
          tone: "error",
          title: `${successful.length} ${successful.length === 1 ? "path" : "paths"} pasted; ${failed.length} failed`,
          detail: `${firstError instanceof Error ? firstError.message : "A file could not be uploaded."} No Enter was sent.${ignoredDetail}`,
          terminalText,
        });
        return;
      }
      showAttachmentFeedback({
        tone: "success",
        title: successful.length === 1 ? "File path pasted" : "File paths pasted",
        detail: `Inserted at the live terminal cursor without Enter.${ignoredDetail}`,
        terminalText,
      }, 7_000);
    };

    const handleAttachmentDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canHandleTerminalAttachmentDrop() || !transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      attachmentDragDepthRef.current += 1;
      setAttachmentDragActive(true);
    };

    const handleAttachmentDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canHandleTerminalAttachmentDrop() || !transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    };

    const handleAttachmentDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
      if (attachmentDragDepthRef.current === 0) return;
      event.preventDefault();
      attachmentDragDepthRef.current = Math.max(0, attachmentDragDepthRef.current - 1);
      if (attachmentDragDepthRef.current === 0) setAttachmentDragActive(false);
    };

    const handleAttachmentDrop = (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canHandleTerminalAttachmentDrop() || !transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      attachmentDragDepthRef.current = 0;
      setAttachmentDragActive(false);
      void uploadAttachmentsIntoTerminal(Array.from(event.dataTransfer.files));
    };

    const copyUploadedAttachmentPaths = async () => {
      if (!attachmentFeedback?.terminalText) return;
      try {
        await navigator.clipboard.writeText(attachmentFeedback.terminalText);
        showAttachmentFeedback({
          ...attachmentFeedback,
          tone: "success",
          title: "File path copied",
          detail: "Paste it wherever you need it; the server file remains private.",
        }, 5_000);
      } catch {
        showAttachmentFeedback({
          ...attachmentFeedback,
          tone: "error",
          title: "Clipboard unavailable",
          detail: "Select the path shown here and copy it manually.",
        });
      }
    };

    const retryUploadedAttachmentPaths = async () => {
      if (!attachmentFeedback?.terminalText || attachmentUploadPendingRef.current) return;
      const generation = attachmentUploadGenerationRef.current;
      const terminalText = attachmentFeedback.terminalText;
      attachmentUploadPendingRef.current = true;
      setAttachmentUploadPending(true);
      const accepted = await submitRef.current(`${terminalText} `, "none");
      if (generation !== attachmentUploadGenerationRef.current) return;
      attachmentUploadPendingRef.current = false;
      setAttachmentUploadPending(false);
      if (accepted) {
        terminalRef.current?.focus();
        showAttachmentFeedback({
          tone: "success",
          title: "File path pasted",
          detail: "Inserted at the live terminal cursor without Enter.",
          terminalText,
        }, 7_000);
      } else {
        showAttachmentFeedback({
          ...attachmentFeedback,
          tone: "error",
          title: "Terminal still unavailable",
          detail: "The file is safe on the server. Reconnect and try pasting again.",
          retry: true,
        });
      }
    };

    useEffect(() => {
      attachmentUploadGenerationRef.current += 1;
      attachmentDragDepthRef.current = 0;
      attachmentUploadPendingRef.current = false;
      setAttachmentDragActive(false);
      setAttachmentUploadPending(false);
      setAttachmentFeedback(null);
      return () => {
        attachmentUploadGenerationRef.current += 1;
        for (const controller of attachmentUploadControllersRef.current) controller.abort();
        attachmentUploadControllersRef.current.clear();
        window.clearTimeout(attachmentFeedbackTimerRef.current);
        attachmentFeedbackTimerRef.current = undefined;
      };
    }, [session]);

    useLayoutEffect(() => {
      const wasEnabled = browserCopyModeRef.current;
      browserCopyModeRef.current = browserCopyMode;
      if (wasEnabled && !browserCopyMode) {
        copySelectionActiveRef.current = false;
        copyWheelRemainderRef.current = 0;
        terminalRef.current?.clearSelection();
      }
    }, [browserCopyMode]);

    useLayoutEffect(() => {
      openFilePathRef.current = onOpenFilePath;
    }, [onOpenFilePath]);

    useLayoutEffect(() => {
      const wasSuspended = layoutSuspendedRef.current;
      layoutSuspendedRef.current = layoutSuspended;
      if (wasSuspended && !layoutSuspended) scheduleFitAndResizeRef.current?.();
    }, [layoutSuspended]);

    useLayoutEffect(() => {
      const frame = window.requestAnimationFrame(() => {
        scheduleFitAndResizeRef.current?.();
      });
      return () => window.cancelAnimationFrame(frame);
    }, [layoutRefreshToken]);

    useImperativeHandle(ref, () => ({
      capture: () => captureTerminal(terminalRef.current),
      send(data: string) {
        if (socketRef.current?.readyState === WebSocket.OPEN) {
          try {
            socketRef.current.send(encoder.encode(data));
            return true;
          } catch {
            return false;
          }
        }
        return false;
      },
      paste(data: string) {
        if (
          socketRef.current?.readyState !== WebSocket.OPEN
          || terminalRef.current === null
        ) return false;
        try {
          terminalRef.current.paste(data);
          return true;
        } catch {
          return false;
        }
      },
      submit(data: string, terminator: TerminalSubmissionTerminator) {
        return submitRef.current(data, terminator);
      },
      submitKeepingPlace(data: string, terminator: TerminalSubmissionTerminator) {
        return submitKeepingPlaceRef.current(data, terminator);
      },
      focus() {
        terminalRef.current?.focus();
      },
      redraw() {
        return redrawRef.current?.() ?? false;
      },
      navigateHistory(action) {
        const sent = requestHistory(action, historyNavigationRef.current);
        // Typing can follow before the reply does.
        if (sent && (action === "page-up" || action === "line-up")) {
          historyTypingRef.current?.setInHistory(true);
        }
        return sent;
      },
      scrollApplication(direction, profile, paneId) {
        const socket = socketRef.current;
        if (socket?.readyState !== WebSocket.OPEN) {
          return Promise.resolve({ status: "disconnected", message: "The terminal is disconnected." });
        }
        const id = nextSubmissionId();
        return new Promise<ApplicationScrollResult>((resolve) => {
          const timer = window.setTimeout(() => {
            applicationScrollRequestsRef.current.delete(id);
            resolve({ status: "rejected", message: "Application scrolling was not confirmed. Try again." });
          }, 8_000);
          applicationScrollRequestsRef.current.set(id, { socket, resolve, timer });
          try {
            socket.send(JSON.stringify({ type: "applicationScroll", id, direction, profile, paneId }));
          } catch {
            window.clearTimeout(timer);
            applicationScrollRequestsRef.current.delete(id);
            resolve({ status: "disconnected", message: "The terminal is disconnected." });
          }
        });
      },
      jumpToLive() {
        terminalRef.current?.scrollToBottom();
        setAwayFromLive(false);
      },
    }), [requestHistory]);

    useEffect(() => {
      if (!hostRef.current) return;
      setAwayFromLive(false);
      setKeepingPlace(false);
      let cancelled = false;
      let ended = false;
      let evicted = false;
      let reconnectTimer: number | undefined;
      let resizeTimer: number | undefined;
      let attempts = 0;
      let lastResize: { socket: WebSocket; cols: number; rows: number } | null = null;
      let terminalElement: HTMLElement | undefined;
      type HoveredTerminalLink = {
        kind: "file" | "web";
        text: string;
        activate: (event: MouseEvent) => void;
      };
      let hoveredTerminalLink: HoveredTerminalLink | null = null;
      let pressedTerminalLink: HoveredTerminalLink | null = null;
      const pendingSubmissions = new Map<string, {
        resolve: (accepted: boolean) => void;
        timer: number;
      }>();
      const rejectHistoryRequests = (socket: WebSocket) => {
        const requests = historyRequestsRef.current.get(socket) ?? [];
        historyRequestsRef.current.delete(socket);
        for (const request of requests) request.onResult?.(request.action, "disconnected");
        for (const [id, request] of applicationScrollRequestsRef.current) {
          if (request.socket !== socket) continue;
          window.clearTimeout(request.timer);
          applicationScrollRequestsRef.current.delete(id);
          request.resolve({ status: "disconnected", message: "The terminal is disconnected." });
        }
      };
      const macBrowser = isMacBrowser();
      const linkModifierLabel = macBrowser ? "Cmd" : "Ctrl";
      const activateTerminalLink = (event: MouseEvent, uri: string) => {
        if (
          browserCopyModeRef.current
          || event.button !== 0
          || !hasTerminalLinkModifier(event, macBrowser)
        ) return;
        openTerminalWebLink(uri);
      };
      const hoverTerminalLink = (_event: MouseEvent, uri: string) => {
        hoveredTerminalLink = {
          kind: "web",
          text: uri,
          activate: (event) => activateTerminalLink(event, uri),
        };
        terminalElement?.setAttribute(
          "title",
          `${linkModifierLabel}+click to open ${uri}`,
        );
      };
      const leaveTerminalLink = (_event: MouseEvent, uri: string) => {
        if (hoveredTerminalLink?.kind !== "web" || hoveredTerminalLink.text !== uri) return;
        hoveredTerminalLink = null;
        pressedTerminalLink = null;
        terminalElement?.removeAttribute("title");
      };
      const activateTerminalFileLink = (event: MouseEvent, path: string) => {
        if (
          browserCopyModeRef.current
          || event.button !== 0
          || !hasTerminalLinkModifier(event, macBrowser)
        ) return;
        openFilePathRef.current?.(path);
      };
      const hoverTerminalFileLink = (_event: MouseEvent, path: string) => {
        if (!openFilePathRef.current) return;
        hoveredTerminalLink = {
          kind: "file",
          text: path,
          activate: (event) => activateTerminalFileLink(event, path),
        };
        terminalElement?.setAttribute(
          "title",
          `${linkModifierLabel}+click to preview ${path}`,
        );
      };
      const leaveTerminalFileLink = (_event: MouseEvent, path: string) => {
        if (hoveredTerminalLink?.kind !== "file" || hoveredTerminalLink.text !== path) return;
        hoveredTerminalLink = null;
        pressedTerminalLink = null;
        terminalElement?.removeAttribute("title");
      };

      const terminal = new Terminal({
        // Agent prompt shading uses xterm's public decoration API.
        allowProposedApi: true,
        cursorBlink: true,
        cursorStyle: "bar",
        fontFamily: '"JetBrains Mono Variable", monospace',
        fontSize: 13,
        fontWeight: 430,
        lineHeight: 1.08,
        letterSpacing: 0,
        scrollback: 5000,
        allowTransparency: true,
        linkHandler: {
          activate: activateTerminalLink,
          hover: hoverTerminalLink,
          leave: leaveTerminalLink,
        },
        theme: terminalTheme,
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(hostRef.current);
      terminalRef.current = terminal;
      // An agent can redraw the rows later, so the text is read right away.
      const selection = terminal.onSelectionChange(() => {
        const text = selectionNoteText(terminal, agentKindRef.current);
        publishTerminalSelection(terminal, text, noteSessionRef.current);
        selectionCallbackRef.current?.(text);
      });
      let suppressTerminalInput = false;
      terminalElement = terminal.element;
      terminal.loadAddon(new WebLinksAddon(activateTerminalLink, {
        hover: hoverTerminalLink,
        leave: leaveTerminalLink,
      }));
      const fileLinks = terminal.registerLinkProvider(new TerminalFileLinkProvider(terminal, {
        activate: activateTerminalFileLink,
        hover: hoverTerminalFileLink,
        leave: leaveTerminalFileLink,
        enabled: () => Boolean(openFilePathRef.current),
      }));
      const terminalDocument = terminalElement?.ownerDocument;
      const replayedMouseEvents = new WeakSet<MouseEvent>();

      const handleCopy = (event: ClipboardEvent) => {
        if (!event.clipboardData || !terminal.hasSelection()) return;
        const selection = terminal.getSelection();
        const kind = agentKindRef.current;
        let text = selection;
        if (kind === "copilot") {
          text = stripCopilotCopyBorder(terminal, selection);
        } else if (browserCopyModeRef.current && (kind === "codex" || kind === "agy")) {
          text = selectionNoteText(terminal, kind);
        }
        if (!text || text === selection) return;
        event.clipboardData.setData("text/plain", text);
        event.preventDefault();
        event.stopImmediatePropagation();
      };

      terminal.attachCustomKeyEventHandler((event) => {
        if (!browserCopyModeRef.current || event.altKey) return true;
        const clipboardModifier = macBrowser
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
        if (!clipboardModifier) return true;
        const key = event.key.toLowerCase();
        return key !== "c" && key !== "v";
      });

      const dispatchMouseEvent = (target: EventTarget, event: MouseEvent) => {
        replayedMouseEvents.add(event);
        suppressTerminalInput = true;
        try {
          target.dispatchEvent(event);
        } finally {
          suppressTerminalInput = false;
        }
      };

      const handleModifiedLinkMouseEvent = (event: MouseEvent) => {
        if (browserCopyModeRef.current || event.button !== 0) return;
        if (event.type === "mousedown") {
          if (
            hoveredTerminalLink === null
            || !hasTerminalLinkModifier(event, macBrowser)
          ) return;
          pressedTerminalLink = hoveredTerminalLink;
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        if (pressedTerminalLink === null) return;
        const link = pressedTerminalLink;
        pressedTerminalLink = null;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (
          hoveredTerminalLink === link
          && hasTerminalLinkModifier(event, macBrowser)
        ) link.activate(event);
      };

      // While a program reads the mouse, xterm selects only with a modifier held. Otherwise it
      // always selects, and Shift would just move the end of an earlier selection.
      const selectionModifier = () => {
        if (terminal.modes.mouseTrackingMode === "none") return null;
        return macBrowser ? "altKey" : "shiftKey";
      };

      const handleCopyMouseDown = (event: MouseEvent) => {
        if (!browserCopyModeRef.current || replayedMouseEvents.has(event)) return;
        event.stopImmediatePropagation();
        if (event.button !== 0 || !terminalElement) return;
        event.preventDefault();
        copySelectionActiveRef.current = true;
        const modifier = selectionModifier();
        const forcedEvent = copyMouseEvent(event, modifier);
        const previousMacSelection = terminal.options.macOptionClickForcesSelection;
        if (modifier === "altKey") terminal.options.macOptionClickForcesSelection = true;
        try {
          dispatchMouseEvent(
            event.target instanceof Element ? event.target : terminalElement,
            forcedEvent,
          );
        } finally {
          if (modifier === "altKey") {
            terminal.options.macOptionClickForcesSelection = previousMacSelection;
          }
        }
      };

      const replayCopyDragEvent = (event: MouseEvent) => {
        if (
          !browserCopyModeRef.current
          || !copySelectionActiveRef.current
          || replayedMouseEvents.has(event)
          || !terminalDocument
        ) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        dispatchMouseEvent(terminalDocument, copyMouseEvent(event, selectionModifier()));
        if (event.type === "mouseup") copySelectionActiveRef.current = false;
      };

      const blockCopyMouseMove = (event: MouseEvent) => {
        if (!browserCopyModeRef.current || replayedMouseEvents.has(event)) return;
        event.stopImmediatePropagation();
      };

      const blockCopyClick = (event: MouseEvent) => {
        if (!browserCopyModeRef.current) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      };

      let copyScrollPending = false;
      const handleCopyWheel = async (event: WheelEvent) => {
        if (!browserCopyModeRef.current || !terminalElement) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const rowHeight = Math.max(1, terminalElement.clientHeight / Math.max(1, terminal.rows));
        const lineDelta = event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? event.deltaY * terminal.rows
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? event.deltaY
            : event.deltaY / rowHeight;
        copyWheelRemainderRef.current += lineDelta;
        const wholeLines = Math.trunc(copyWheelRemainderRef.current);
        if (wholeLines === 0) return;
        copyWheelRemainderRef.current -= wholeLines;
        const scroll = copyModeScrollRef.current;
        if (!scroll) {
          terminal.scrollLines(wholeLines);
          return;
        }
        if (copySelectionActiveRef.current || copyScrollPending) return;

        // tmux and application scrolling replace rows at the selected coordinates.
        terminal.clearSelection();
        copyScrollPending = true;
        try {
          await scroll(wholeLines < 0 ? "up" : "down");
        } finally {
          copyScrollPending = false;
        }
      };

      terminalElement?.addEventListener("copy", handleCopy, true);
      terminalElement?.addEventListener("mousedown", handleModifiedLinkMouseEvent, true);
      terminalElement?.addEventListener("mouseup", handleModifiedLinkMouseEvent, true);
      terminalElement?.addEventListener("mousedown", handleCopyMouseDown, true);
      terminalElement?.addEventListener("mousemove", blockCopyMouseMove, true);
      terminalElement?.addEventListener("click", blockCopyClick, true);
      terminalElement?.addEventListener("wheel", handleCopyWheel, { capture: true, passive: false });
      terminalDocument?.addEventListener("mousemove", replayCopyDragEvent, true);
      terminalDocument?.addEventListener("mouseup", replayCopyDragEvent, true);
      const redraw = () => {
        if (cancelled || terminalRef.current !== terminal) return false;
        try {
          // xterm uses this public repair API to invalidate its renderer and repaint all rows.
          terminal.clearTextureAtlas();
          return true;
        } catch {
          return false;
        }
      };
      redrawRef.current = redraw;

      const sendInput = (data: string) => {
        if (socketRef.current?.readyState === WebSocket.OPEN) {
          socketRef.current.send(encoder.encode(data));
        }
      };
      const historyTyping = new HistoryTyping({
        request: (action, done) => {
          const sent = requestHistory(action, (_action, result, inHistory) => {
            if (!cancelled) done(result === "accepted" ? inHistory : undefined);
          });
          if (!sent) done(undefined);
        },
        stage: (text, continuing) => {
          if (!historyInputRef.current?.(text, continuing)) return false;
          // The draft has the keyboard now, so xterm misses this key's release
          // and would ignore text dictated into the terminal later. Releasing
          // Shift clears that state without taking the focus back.
          terminal.textarea?.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", keyCode: 16 }));
          return true;
        },
        send: sendInput,
      });
      historyTypingRef.current = historyTyping;

      // Output waits here while the server scrolls an agent back to the text on
      // screen, and is then painted in one go. Nothing moves in between.
      let holds = 0;
      let heldOutput: Uint8Array[] = [];
      const holdOutput = () => {
        holds += 1;
        setKeepingPlace(true);
        let timer = 0;
        let released = false;
        const resume = () => {
          if (released) return;
          released = true;
          window.clearTimeout(timer);
          holds -= 1;
          if (holds > 0 || cancelled) return;
          const output = new Uint8Array(heldOutput.reduce((length, data) => length + data.length, 0));
          let offset = 0;
          for (const data of heldOutput) {
            output.set(data, offset);
            offset += data.length;
          }
          heldOutput = [];
          setKeepingPlace(false);
          if (output.length > 0) terminal.write(output);
        };
        // Never leave the terminal frozen, whatever happens to the caller.
        timer = window.setTimeout(resume, PLACE_TIMEOUT_MS + 3_000);
        return resume;
      };

      const pendingPlaces = new Map<string, { resolve: (place: TerminalPlace) => void; timer: number }>();
      // While a submission holds the view at the bottom of tmux history, it looks
      // like one left there by an earlier visit. That one is left automatically.
      let keptInHistory = false;
      const settlePlace = (id: string, place: TerminalPlace) => {
        const pending = pendingPlaces.get(id);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        pendingPlaces.delete(id);
        pending.resolve(place);
      };

      const settleSubmission = (id: string, accepted: boolean, place?: string) => {
        const pending = pendingSubmissions.get(id);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        pendingSubmissions.delete(id);
        const inHistory = accepted && place === "kept";
        if (accepted) {
          keptInHistory = inHistory;
          historyTyping.setInHistory(inHistory);
          if (inHistory) historyNavigationRef.current?.("settle", "accepted", true);
          else historyNavigationRef.current?.("exit", "accepted");
        }
        if (!pendingPlaces.has(id)) {
          if (accepted) {
            terminal.scrollToBottom();
            setAwayFromLive(false);
          }
        } else if (!accepted) settlePlace(id, "disconnected");
        // An older server does not say, and has already left the place.
        else if (place !== "pending") settlePlace(id, inHistory ? "kept" : "lost");
        pending.resolve(accepted);
      };

      const rejectPendingSubmissions = () => {
        for (const id of [...pendingSubmissions.keys()]) settleSubmission(id, false);
        for (const id of [...pendingPlaces.keys()]) settlePlace(id, "disconnected");
      };

      const sendSubmission = (
        id: string, data: string, terminator: TerminalSubmissionTerminator, keepPlace?: string,
      ) => {
        const socket = socketRef.current;
        if (socket?.readyState !== WebSocket.OPEN || terminalRef.current !== terminal) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          const timer = window.setTimeout(() => settleSubmission(id, false), SUBMISSION_TIMEOUT_MS);
          pendingSubmissions.set(id, { resolve, timer });
          try {
            socket.send(JSON.stringify({ type: "submit", id, data, terminator, keepPlace }));
          } catch {
            settleSubmission(id, false);
          }
        });
      };
      submitRef.current = (data, terminator) => sendSubmission(nextSubmissionId(), data, terminator);
      submitKeepingPlaceRef.current = (data, terminator) => {
        const id = nextSubmissionId();
        const resume = holdOutput();
        const place = new Promise<TerminalPlace>((resolve) => {
          const timer = window.setTimeout(() => settlePlace(id, "lost"), PLACE_TIMEOUT_MS);
          pendingPlaces.set(id, { resolve, timer });
        });
        const accepted = sendSubmission(id, data, terminator, agentKindRef.current ?? "other");
        void accepted.then((sent) => { if (!sent) settlePlace(id, "disconnected"); });
        return { accepted, place, resume };
      };

      // An earlier visit can leave a pane at the bottom of tmux history, and so
      // can resizing one that is scrolled back. It looks live there but is frozen.
      const leaveHistoryBottom = () => {
        if (historyTyping.mayBeInHistory && !keptInHistory) requestHistory("settle", historyNavigationRef.current);
      };

      const sendResize = () => {
        const socket = socketRef.current;
        if (socket?.readyState === WebSocket.OPEN) {
          if (
            lastResize?.socket === socket
            && lastResize.cols === terminal.cols
            && lastResize.rows === terminal.rows
          ) return;
          socket.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
          lastResize = { socket, cols: terminal.cols, rows: terminal.rows };
          leaveHistoryBottom();
        }
      };

      const sendViewFocus = () => {
        const socket = socketRef.current;
        if (viewId && socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: "viewFocus",
            active: document.visibilityState === "visible" && document.hasFocus(),
          }));
        }
      };

      const fitAndResize = () => {
        if (cancelled || layoutSuspendedRef.current || !hostRef.current) return;
        try {
          fit.fit();
          // Invalidate every row after the host grows so xterm paints the newly exposed area.
          terminal.refresh(0, terminal.rows - 1);
          sendResize();
        } catch {
          // The terminal can briefly have zero height while the mobile keyboard moves.
        }
      };

      const scheduleFitAndResize = () => {
        if (layoutSuspendedRef.current) return;
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(fitAndResize, 80);
      };
      scheduleFitAndResizeRef.current = scheduleFitAndResize;

      const onBrowserFocus = () => {
        sendViewFocus();
        scheduleFitAndResize();
        // Another window or device may have scrolled this pane back meanwhile.
        if (document.visibilityState === "visible" && document.hasFocus() && !keptInHistory) {
          requestHistory("settle", historyNavigationRef.current);
        }
      };

      let firstOutput = true;
      let initialPaintTimer: number | undefined;
      const revealInitialPaint = () => {
        window.clearTimeout(initialPaintTimer);
        initialPaintTimer = undefined;
        terminalElement?.removeAttribute("data-initial-redraw");
      };
      const writeOutput = (data: Uint8Array) => {
        if (firstOutput && data.byteLength > 0) {
          firstOutput = false;
          if (agentKindRef.current === "agy" && terminalElement) {
            // Attaching can resize the pane. Antigravity can clear and redraw it across
            // multiple frames. Let xterm process them behind a bounded visual hold.
            terminalElement.setAttribute("data-initial-redraw", "");
            initialPaintTimer = window.setTimeout(revealInitialPaint, ANTIGRAVITY_INITIAL_PAINT_MS);
          }
        }
        if (holds > 0) heldOutput.push(data);
        else terminal.write(data);
      };

      const connect = () => {
        if (cancelled || ended) return;
        onStateChange(attempts > 0 ? "reconnecting" : "connecting");
        const { cols, rows } = terminal;
        const socket = new WebSocket(
          terminalWebSocketUrl(session, cols, rows, ignoreSize, identity,
            viewId ? { id: viewId, scope: viewScope ?? null, group: viewGroup ?? null } : undefined),
        );
        socket.binaryType = "arraybuffer";
        socketRef.current = socket;
        lastResize = { socket, cols, rows };

        socket.addEventListener("open", () => {
          if (!cancelled) sendResize();
        });
        socket.addEventListener("message", (event) => {
          if (cancelled || evicted) return;
          if (event.data instanceof ArrayBuffer) {
            writeOutput(new Uint8Array(event.data));
            return;
          }
          if (event.data instanceof Blob) {
            void event.data.arrayBuffer().then((data) => {
              if (!cancelled && !evicted) writeOutput(new Uint8Array(data));
            });
            return;
          }
          try {
            const message = JSON.parse(String(event.data)) as {
              type: string;
              id?: string;
              paneId?: string | null;
              message?: string;
              action?: string;
              inHistory?: boolean;
              place?: string;
              kept?: boolean;
            };
            if (message.type === "inputAck" && message.id) {
              settleSubmission(message.id, true, message.place);
            } else if (message.type === "inputNack" && message.id) {
              settleSubmission(message.id, false);
            } else if (message.type === "placeAck" && message.id) {
              settlePlace(message.id, message.kept === true ? "kept" : "lost");
            } else if (
              (message.type === "applicationScrollAck" || message.type === "applicationScrollNack")
              && message.id
            ) {
              const pending = applicationScrollRequestsRef.current.get(message.id);
              if (pending?.socket === socket && socketRef.current === socket) {
                applicationScrollRequestsRef.current.delete(message.id);
                window.clearTimeout(pending.timer);
                if (message.type === "applicationScrollAck") historyTyping.setInHistory(false);
                pending.resolve(message.type === "applicationScrollAck"
                  ? { status: "accepted", paneId: message.paneId || undefined }
                  : { status: "rejected", message: message.message || "Application scrolling is unavailable." });
              }
            } else if (message.type === "historyAck" || message.type === "historyNack") {
              const requests = historyRequestsRef.current.get(socket);
              const request = requests?.[0];
              if (requests && request && request.action === message.action && socketRef.current === socket) {
                requests.shift();
                if (requests.length === 0) historyRequestsRef.current.delete(socket);
                if (message.type === "historyAck") {
                  keptInHistory = false;
                  historyTyping.setInHistory(message.inHistory === true || requests.some(
                    ({ action }) => action === "page-up" || action === "line-up",
                  ));
                  request.onResult?.(request.action, "accepted", message.inHistory);
                } else request.onResult?.(request.action, "rejected");
              }
            } else if (message.type === "ready") {
              attempts = 0;
              keptInHistory = false;
              historyTyping.setInHistory(message.inHistory === true);
              leaveHistoryBottom();
              sendViewFocus();
              onPaneChange(message.paneId || null);
              onStateChange("live");
            } else if (message.type === "viewEvicted") {
              evicted = true;
              ended = true;
              if (socketRef.current === socket) socketRef.current = null;
              rejectPendingSubmissions();
              rejectHistoryRequests(socket);
              onStateChange("disconnected");
              onViewEvictedRef.current?.();
              socket.close();
            } else if (message.type === "exit") {
              ended = true;
              onStateChange("ended");
              socket.close();
            } else if (message.type === "error") {
              revealInitialPaint();
              terminal.writeln(`\r\n[Muxdeck: ${message.message || "terminal error"}]`);
              onStateChange("error");
            }
          } catch {
            // Only JSON control frames are sent as text.
          }
        });
        socket.addEventListener("close", (event) => {
          revealInitialPaint();
          if (socketRef.current === socket) socketRef.current = null;
          rejectPendingSubmissions();
          rejectHistoryRequests(socket);
          historyTyping.setInHistory(false);
          if (!cancelled && !ended && event.code === 4004) {
            ended = true;
            onStateChange("disconnected");
            onViewEvictedRef.current?.();
          }
          if (cancelled || ended) return;
          attempts += 1;
          onStateChange("reconnecting");
          reconnectTimer = window.setTimeout(connect, Math.min(1000 * 2 ** (attempts - 1), 8000));
        });
        socket.addEventListener("error", () => {
          if (!cancelled && !ended) onStateChange("error");
        });
      };

      const input = terminal.onData((data) => {
        if (suppressTerminalInput || ended) return;
        if (historyInputRef.current && historyTyping.take(data)) return;
        sendInput(data);
      });
      const scroll = terminal.onScroll(() => {
        const buffer = terminal.buffer.active;
        setAwayFromLive(buffer.viewportY < buffer.baseY);
      });
      const resizeObserver = new ResizeObserver(() => {
        scheduleFitAndResize();
      });
      resizeObserver.observe(hostRef.current);
      window.visualViewport?.addEventListener("resize", scheduleFitAndResize);
      window.visualViewport?.addEventListener("scroll", scheduleFitAndResize);
      window.addEventListener("focus", onBrowserFocus);
      window.addEventListener("blur", sendViewFocus);
      document.addEventListener("visibilitychange", onBrowserFocus);

      requestAnimationFrame(() => {
        fitAndResize();
        connect();
      });

      return () => {
        cancelled = true;
        revealInitialPaint();
        submitRef.current = async () => false;
        submitKeepingPlaceRef.current = () => (
          { accepted: Promise.resolve(false), place: Promise.resolve("disconnected"), resume: () => {} }
        );
        rejectPendingSubmissions();
        onStateChange("disconnected");
        window.clearTimeout(reconnectTimer);
        window.clearTimeout(resizeTimer);
        if (scheduleFitAndResizeRef.current === scheduleFitAndResize) {
          scheduleFitAndResizeRef.current = null;
        }
        if (redrawRef.current === redraw) redrawRef.current = null;
        if (historyTypingRef.current === historyTyping) historyTypingRef.current = null;
        copySelectionActiveRef.current = false;
        copyWheelRemainderRef.current = 0;
        terminalElement?.removeEventListener("copy", handleCopy, true);
        terminalElement?.removeEventListener("mousedown", handleModifiedLinkMouseEvent, true);
        terminalElement?.removeEventListener("mouseup", handleModifiedLinkMouseEvent, true);
        terminalElement?.removeEventListener("mousedown", handleCopyMouseDown, true);
        terminalElement?.removeEventListener("mousemove", blockCopyMouseMove, true);
        terminalElement?.removeEventListener("click", blockCopyClick, true);
        terminalElement?.removeEventListener("wheel", handleCopyWheel, true);
        terminalDocument?.removeEventListener("mousemove", replayCopyDragEvent, true);
        terminalDocument?.removeEventListener("mouseup", replayCopyDragEvent, true);
        resizeObserver.disconnect();
        window.visualViewport?.removeEventListener("resize", scheduleFitAndResize);
        window.visualViewport?.removeEventListener("scroll", scheduleFitAndResize);
        window.removeEventListener("focus", onBrowserFocus);
        window.removeEventListener("blur", sendViewFocus);
        document.removeEventListener("visibilitychange", onBrowserFocus);
        input.dispose();
        scroll.dispose();
        fileLinks.dispose();
        if (socketRef.current) {
          rejectHistoryRequests(socketRef.current);
          socketRef.current.close(1000, "view closed");
        }
        socketRef.current = null;
        promptThemeRef.current?.dispose();
        promptThemeRef.current = null;
        terminal.dispose();
        selection.dispose();
        publishTerminalSelection(terminal, "");
        selectionCallbackRef.current?.("");
        terminalRef.current = null;
      };
    }, [identity, ignoreSize, onPaneChange, onStateChange, session, viewId, viewScope, viewGroup]);

    useEffect(() => {
      const terminal = terminalRef.current;
      if (!terminal) return;
      // OMP can emit a fixed draft color designed for a different terminal background.
      terminal.options.minimumContrastRatio = agentKind === "omp" ? 4.5 : 1;
      const attachTheme = agentKind === "codex" ? attachCodexComposerTheme
        : agentKind === "copilot" ? attachCopilotPromptTheme
        : agentKind === "omp" ? attachOmpPromptTheme
        : null;
      if (!attachTheme) return;
      const adapter = attachTheme(terminal, theme, terminalTheme.background);
      promptThemeRef.current = adapter;
      return () => {
        adapter.dispose();
        if (promptThemeRef.current === adapter) promptThemeRef.current = null;
      };
      // Theme updates are applied in place below; agent detection must not reconnect the PTY.
    }, [agentKind, identity, ignoreSize, onPaneChange, onStateChange, session, viewId, viewScope, viewGroup]);

    useEffect(() => {
      if (terminalRef.current) {
        terminalRef.current.options.theme = terminalTheme;
        promptThemeRef.current?.setTheme(theme, terminalTheme.background);
      }
    }, [theme, terminalTheme]);

    return (
      <div
        id={elementId}
        className="terminal-stage"
        data-copy-mode={browserCopyMode ? "true" : "false"}
        data-attachment-drag-active={attachmentDragActive ? "true" : "false"}
        data-attachment-uploading={attachmentUploadPending ? "true" : "false"}
        role="tabpanel"
        aria-label={`${session} live terminal`}
        aria-busy={attachmentUploadPending}
        onDragEnterCapture={handleAttachmentDragEnter}
        onDragOverCapture={handleAttachmentDragOver}
        onDragLeaveCapture={handleAttachmentDragLeave}
        onDropCapture={handleAttachmentDrop}
      >
        <div
          ref={hostRef}
          className="terminal-host"
          onPointerDown={(event) => {
            if (event.pointerType !== "touch") terminalRef.current?.focus();
          }}
        />
        {awayFromLive && (
          <button type="button" className="jump-live" onClick={() => {
            terminalRef.current?.scrollToBottom();
            setAwayFromLive(false);
          }}>
            Jump to live
          </button>
        )}
        {keepingPlace && <div className="terminal-keeping-place" role="status">Keeping your place…</div>}
        {(attachmentDragActive || attachmentUploadPending) && (
          <div className="terminal-attachment-drop-overlay" role="status" aria-live="polite">
            <AttachmentIcon />
            <strong>{attachmentUploadPending ? "Uploading files..." : "Drop files into terminal input"}</strong>
            <span>{attachmentUploadPending
              ? "The private server path will be pasted when the upload finishes."
              : "Uploads to this host, pastes the path at the cursor, and never presses Enter."}</span>
          </div>
        )}
        {!attachmentDragActive && !attachmentUploadPending && attachmentFeedback && (
          <aside
            className={`terminal-attachment-feedback ${attachmentFeedback.tone}`}
            role={attachmentFeedback.tone === "error" ? "alert" : "status"}
            aria-live="polite"
          >
            <AttachmentIcon />
            <div>
              <strong>{attachmentFeedback.title}</strong>
              <span>{attachmentFeedback.detail}</span>
              {attachmentFeedback.terminalText && (
                <code title={attachmentFeedback.terminalText}>{attachmentFeedback.terminalText}</code>
              )}
            </div>
            <div className="terminal-attachment-feedback-actions">
              {attachmentFeedback.retry && (
                <button type="button" onClick={() => void retryUploadedAttachmentPaths()}>
                  Paste again
                </button>
              )}
              {attachmentFeedback.terminalText && (
                <button
                  type="button"
                  title={attachmentFeedback.terminalText}
                  aria-label="Copy uploaded file path"
                  onClick={() => void copyUploadedAttachmentPaths()}
                >
                  Copy path
                </button>
              )}
              <button
                type="button"
                className="terminal-attachment-feedback-dismiss"
                aria-label="Dismiss file attachment status"
                onClick={clearAttachmentFeedback}
              >
                <CloseIcon />
              </button>
            </div>
          </aside>
        )}
      </div>
    );
  },
);
