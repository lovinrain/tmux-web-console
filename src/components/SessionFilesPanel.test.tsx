import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  copySessionFileEntry,
  createSessionFileEntry,
  deleteSessionFileEntry,
  downloadSessionFileEntries,
  listSessionFiles,
  moveSessionFileEntry,
  previewSessionFile,
  resolveSessionFilePath,
  saveSessionFileContent,
  searchSessionFiles,
  sessionFileDownloadUrl,
  sessionFileHtmlUrl,
  sessionFileImageUrl,
  sessionFilePdfUrl,
  sessionFileSvgUrl,
  uploadSessionFile,
  uploadSessionFileToClipboard,
  type SessionDirectoryListing,
  type SessionFileEntry,
  type SessionFilePreview,
} from "../api";
import {
  SESSION_FILES_LAYOUT_STORAGE_KEY,
  SESSION_FILES_RECENTS_STORAGE_KEY,
  SessionFilesPanel,
} from "./SessionFilesPanel";

vi.mock("../api", () => ({
  ApiRequestError: class ApiRequestError extends Error {
    status: number;

    constructor(message: string, status: number) {
      super(message);
      this.name = "ApiRequestError";
      this.status = status;
    }
  },
  copySessionFileEntry: vi.fn(),
  createSessionFileEntry: vi.fn(),
  deleteSessionFileEntry: vi.fn(),
  downloadSessionFileEntries: vi.fn(),
  listSessionFiles: vi.fn(),
  moveSessionFileEntry: vi.fn(),
  previewSessionFile: vi.fn(),
  resolveSessionFilePath: vi.fn(),
  saveSessionFileContent: vi.fn(),
  searchSessionFiles: vi.fn(),
  sessionFileDownloadUrl: vi.fn(),
  sessionFileHtmlUrl: vi.fn(),
  sessionFileImageUrl: vi.fn(),
  sessionFilePdfUrl: vi.fn(),
  sessionFileSvgUrl: vi.fn(),
  uploadSessionFile: vi.fn(),
  uploadSessionFileToClipboard: vi.fn(),
}));

function apiError(message: string, status: number): Error {
  return new ApiRequestError(message, status);
}

function textPreview(
  name: string,
  path: string,
  content: string,
  overrides: Partial<SessionFilePreview> = {},
): SessionFilePreview {
  return {
    root: "/work/project",
    name,
    path,
    absolutePath: `/work/project/${path}`,
    terminalText: `/work/project/${path}`,
    kind: "text",
    mediaType: "text/plain",
    size: content.length,
    modified: 1_700_000_000,
    truncated: false,
    previewBytes: content.length,
    content,
    editable: true,
    ...overrides,
  };
}

function entry(
  name: string,
  path: string,
  kind: SessionFileEntry["kind"],
  overrides: Partial<SessionFileEntry> = {},
): SessionFileEntry {
  const absolutePath = `/work/project/${path}`;
  return {
    name,
    path,
    absolutePath,
    terminalText: absolutePath.includes(" ") ? `'${absolutePath}'` : absolutePath,
    kind,
    size: kind === "file" ? 14 : null,
    modified: 1_700_000_000,
    hidden: name.startsWith("."),
    symlink: false,
    accessible: true,
    ...overrides,
  };
}

function listing(path: string, entries: SessionFileEntry[]): SessionDirectoryListing {
  const absolutePath = path ? `/work/project/${path}` : "/work/project";
  return {
    root: "/work/project",
    path,
    absolutePath,
    terminalText: absolutePath,
    entries,
    truncated: false,
    limit: 1_000,
    rootParent: "/work",
  };
}

function listingAt(
  root: string,
  entries: SessionFileEntry[],
  rootParent: string | null,
): SessionDirectoryListing {
  return {
    root,
    path: "",
    absolutePath: root,
    terminalText: root,
    entries,
    truncated: false,
    limit: 1_000,
    rootParent,
  };
}

function renderPanel(overrides: {
  onClose?: () => void;
  onInsertPath?: (terminalText: string) => boolean;
  openPathRequest?: { id: number; path: string };
  sessionName?: string;
  sessionId?: string;
  paneId?: string;
  panePath?: string;
} = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  const onInsertPath = overrides.onInsertPath ?? vi.fn(() => true);
  const result = render(
    <SessionFilesPanel
      sessionName={overrides.sessionName ?? "agent"}
      sessionId={overrides.sessionId ?? "$7"}
      paneId={overrides.paneId ?? "%3"}
      panePath={overrides.panePath ?? "/work/project"}
      openPathRequest={overrides.openPathRequest}
      onClose={onClose}
      onInsertPath={onInsertPath}
    />,
  );
  return { ...result, onClose, onInsertPath };
}

function dispatchPointer(
  element: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  pointerId: number,
  clientX: number,
  clientY: number,
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX,
    clientY,
  });
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: "mouse" },
    isPrimary: { value: true },
  });
  fireEvent(element, event);
}

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  vi.mocked(sessionFileDownloadUrl).mockReturnValue("/files/download");
  vi.mocked(sessionFileHtmlUrl).mockReturnValue("/files/html");
  vi.mocked(sessionFileImageUrl).mockReturnValue("/files/image");
  vi.mocked(sessionFilePdfUrl).mockReturnValue("/files/pdf");
  vi.mocked(sessionFileSvgUrl).mockReturnValue("/files/svg");
  vi.mocked(resolveSessionFilePath).mockImplementation(async (_target, path) => ({
    kind: "directory",
    root: path,
    path: "",
    absolutePath: path,
    entry: null,
  }));
  document.documentElement.classList.remove(
    "session-files-panel-moving",
    "session-files-panel-resizing",
    "session-files-panel-resizing-top-left",
    "session-files-panel-resizing-top-right",
    "session-files-panel-resizing-bottom-left",
    "session-files-panel-resizing-bottom-right",
    "session-files-panel-resizing-left",
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
  Object.defineProperties(URL, {
    createObjectURL: {
      configurable: true,
      value: vi.fn(() => "blob:muxdeck-archive"),
    },
    revokeObjectURL: {
      configurable: true,
      value: vi.fn(),
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SessionFilesPanel", () => {
  it("uploads the selected file once, shows its public link, and copies that link", async () => {
    const file = entry("read me.txt", "reports/read me.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [file]));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(file.name, file.path, "file contents"));
    let complete!: (result: { url: string; name: string; size: number }) => void;
    vi.mocked(uploadSessionFileToClipboard).mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    const { onInsertPath } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    expect(uploadSessionFileToClipboard).not.toHaveBeenCalled();
    fireEvent.click(await within(panel).findByRole("button", { name: "File read me.txt" }));
    const upload = within(panel).getByRole("button", { name: "Upload selected file to Clipboard" });
    expect(upload).toHaveAttribute("title", "Upload this file to the public Clipboard at /c");
    fireEvent.click(upload);
    fireEvent.click(upload);
    expect(uploadSessionFileToClipboard).toHaveBeenCalledTimes(1);
    expect(uploadSessionFileToClipboard).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      file.path,
      expect.any(AbortSignal),
    );
    expect(upload).toBeDisabled();
    expect(upload).toHaveTextContent("Uploading…");
    expect(within(panel).queryByRole("group", { name: "Uploaded Clipboard file" })).not.toBeInTheDocument();
    const url = "https://la.99818888.xyz/c/123";
    await act(async () => complete({ url, name: file.name, size: 14 }));
    const result = within(panel).getByRole("group", { name: "Uploaded Clipboard file" });
    expect(within(result).getByRole("link", { name: url })).toHaveAttribute("href", url);
    expect(within(result).getByRole("link", { name: url })).toHaveAttribute("rel", "noopener noreferrer");
    expect(upload).toBeEnabled();
    expect(within(panel).getByRole("status")).toHaveTextContent("Uploaded read me.txt to public Clipboard");
    fireEvent.click(within(result).getByRole("button", { name: "Copy uploaded Clipboard link" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(url));
    expect(within(panel).getByRole("status")).toHaveTextContent("Clipboard link copied");
    expect(onInsertPath).not.toHaveBeenCalled();
  });

  it("reports a rejected Clipboard upload without retrying or showing a success link", async () => {
    const file = entry("notes.txt", "notes.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [file]));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(file.name, file.path, "notes"));
    vi.mocked(uploadSessionFileToClipboard).mockRejectedValue(apiError("Clipboard is full", 507));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File notes.txt" }));
    const upload = within(panel).getByRole("button", { name: "Upload selected file to Clipboard" });
    fireEvent.click(upload);
    expect(await within(panel).findByText("Clipboard is full")).toBeInTheDocument();
    expect(upload).toBeEnabled();
    expect(uploadSessionFileToClipboard).toHaveBeenCalledTimes(1);
    expect(within(panel).queryByRole("group", { name: "Uploaded Clipboard file" })).not.toBeInTheDocument();
  });

  it("aborts an upload on a session change, ignores its late result, and aborts on close", async () => {
    const first = entry("first.txt", "first.txt", "file");
    const second = entry("second.txt", "second.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [first, second]));
    vi.mocked(previewSessionFile).mockImplementation(async (_target, path) => textPreview(path, path, "contents"));
    let complete!: (result: { url: string; name: string; size: number }) => void;
    vi.mocked(uploadSessionFileToClipboard).mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    const { rerender, unmount } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File first.txt" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Upload selected file to Clipboard" }));
    const signal = vi.mocked(uploadSessionFileToClipboard).mock.calls[0][2]!;
    rerender(<SessionFilesPanel sessionName="agent-two" sessionId="$8" paneId="%4" panePath="/work/project" onClose={vi.fn()} onInsertPath={vi.fn(() => true)} />);
    expect(signal.aborted).toBe(true);
    await act(async () => complete({ url: "https://la.99818888.xyz/c/123", name: first.name, size: 14 }));
    expect(within(panel).queryByRole("group", { name: "Uploaded Clipboard file" })).not.toBeInTheDocument();
    fireEvent.click(await within(panel).findByRole("button", { name: "File second.txt" }));
    expect(within(panel).getByRole("button", { name: "Upload selected file to Clipboard" })).toBeEnabled();
    vi.mocked(uploadSessionFileToClipboard).mockReturnValue(new Promise(() => {}));
    fireEvent.click(within(panel).getByRole("button", { name: "Upload selected file to Clipboard" }));
    const secondSignal = vi.mocked(uploadSessionFileToClipboard).mock.calls[1][2]!;
    expect(secondSignal.aborted).toBe(false);
    unmount();
    expect(secondSignal.aborted).toBe(true);
  });

  it("disables Clipboard upload for empty files and unsaved edits", async () => {
    const empty = entry("empty.txt", "empty.txt", "file", { size: 0 });
    const notes = entry("notes.txt", "notes.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [empty, notes]));
    vi.mocked(previewSessionFile).mockImplementation(async (_target, path) => textPreview(path, path, path === "empty.txt" ? "" : "saved text"));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    expect(within(panel).queryByRole("button", { name: "Upload selected file to Clipboard" })).not.toBeInTheDocument();
    fireEvent.click(await within(panel).findByRole("button", { name: "File empty.txt" }));
    const upload = within(panel).getByRole("button", { name: "Upload selected file to Clipboard" });
    expect(upload).toBeDisabled();
    fireEvent.click(upload);
    fireEvent.click(within(panel).getByRole("button", { name: "File notes.txt" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.txt" }));
    fireEvent.change(within(panel).getByLabelText("Contents of notes.txt"), { target: { value: "unsaved text" } });
    expect(upload).toBeDisabled();
    expect(upload).toHaveAttribute("title", "Save your edits before uploading to Clipboard");
    fireEvent.click(upload);
    expect(uploadSessionFileToClipboard).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole("button", { name: "Discard" }));
    expect(upload).toBeEnabled();
  });

  it("backgrounds without remounting or losing an unsaved editor, selection, filter or layout", async () => {
    const target = entry("notes.md", "notes.md", "file", { size: 5 });
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview("notes.md", "notes.md", "first"));
    const props = { sessionName: "agent", sessionId: "$7", paneId: "%3", panePath: "/work/project", onClose: vi.fn(), onBackground: vi.fn(), onInsertPath: vi.fn(() => true) };
    const view = render(<SessionFilesPanel {...props} />);
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    const editor = within(panel).getByLabelText("Contents of notes.md");
    fireEvent.change(editor, { target: { value: "unsaved draft" } });
    fireEvent.change(within(panel).getByLabelText("Filter files"), { target: { value: "notes" } });
    fireEvent.click(within(panel).getByLabelText("Select notes.md"));
    const calls = vi.mocked(listSessionFiles).mock.calls.length;
    const previewCalls = vi.mocked(previewSessionFile).mock.calls.length;
    const layout = panel.getAttribute("style");
    fireEvent.click(within(panel).getByRole("button", { name: "Background" }));
    expect(props.onBackground).toHaveBeenCalledOnce();
    view.rerender(<SessionFilesPanel {...props} backgrounded />);
    expect(panel).not.toBeVisible();
    expect(panel).toHaveAttribute("inert");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    view.rerender(<SessionFilesPanel {...props} />);
    expect(screen.getByRole("dialog", { name: "Files" })).toBe(panel);
    expect(within(panel).getByLabelText("Contents of notes.md")).toBe(editor);
    expect(editor).toHaveValue("unsaved draft");
    expect(within(panel).getByLabelText("Filter files")).toHaveValue("notes");
    expect(within(panel).getByLabelText("Select notes.md")).toBeChecked();
    expect(panel.getAttribute("style")).toBe(layout);
    expect(listSessionFiles).toHaveBeenCalledTimes(calls);
    expect(previewSessionFile).toHaveBeenCalledTimes(previewCalls);
    expect(listSessionFiles).toHaveBeenCalledWith({ session: "agent", sessionId: "$7", paneId: "%3", root: "/work/project" }, "", expect.any(AbortSignal));
  });

  it("leaves a backgrounded locator untouched by terminal Escape", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    const props = { sessionName: "agent", sessionId: "$7", paneId: "%3", panePath: "/work/project", onClose: vi.fn(), onBackground: vi.fn(), onInsertPath: vi.fn(() => true) };
    const view = render(<SessionFilesPanel {...props} />);
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", { name: "Open fuzzy file locator" }));
    fireEvent.change(within(panel).getByLabelText("Fuzzy file search"), { target: { value: "readme" } });
    view.rerender(<SessionFilesPanel {...props} backgrounded />);
    expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(true);
    view.rerender(<SessionFilesPanel {...props} />);
    expect(within(panel).getByLabelText("Fuzzy file search")).toHaveValue("readme");
  });

  it("renders complete Markdown only on request and returns to raw source", async () => {
    const markdown = [
      "# Release notes",
      "",
      "- First item",
      "- Second item",
      "",
      "| Name | State |",
      "| --- | --- |",
      "| Preview | Ready |",
      "",
      "[Documentation](https://example.com/docs)",
      "",
      "![tracking pixel](https://tracker.invalid/pixel.png)",
      "",
      "<script>window.__markdownUnsafe = true</script>",
    ].join("\n");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("README.md", "README.md", "file"),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "README.md",
      "README.md",
      markdown,
      { mediaType: "text/markdown" },
    ));

    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File README.md" }));

    const previewButton = await within(panel).findByRole("button", {
      name: "Preview README.md as rendered Markdown",
    });
    expect(previewButton).toHaveAttribute("aria-pressed", "false");
    const raw = within(panel).getByText((_, element) => (
      element?.tagName === "PRE" && element.textContent === markdown
    ));
    expect(raw).toBeInTheDocument();
    expect(within(panel).queryByRole("document", {
      name: "Rendered Markdown preview",
    })).not.toBeInTheDocument();

    fireEvent.click(previewButton);
    const rendered = await within(panel).findByRole("document", {
      name: "Rendered Markdown preview",
    });
    expect(rendered.style.getPropertyValue("--session-file-markdown-font-size"))
      .toBe("11px");
    expect(within(rendered).getByRole("heading", {
      level: 1,
      name: "Release notes",
    })).toBeInTheDocument();
    expect(within(rendered).getByRole("list")).toHaveTextContent("First item");
    expect(within(rendered).getByRole("table")).toHaveTextContent("PreviewReady");
    expect(within(rendered).getByRole("link", { name: "Documentation" }))
      .toHaveAttribute("href", "https://example.com/docs");
    expect(within(rendered).getByRole("link", { name: "Documentation" }))
      .toHaveAttribute("target", "_blank");
    expect(within(rendered).getByRole("note"))
      .toHaveTextContent("Image not loaded: tracking pixel");
    expect(rendered.querySelector("img")).toBeNull();
    expect(rendered.querySelector("script")).toBeNull();
    expect(rendered).not.toHaveTextContent("window.__markdownUnsafe");

    const fontSizeControls = within(panel).getByRole("group", {
      name: "Rendered Markdown text size",
    });
    const decreaseFont = within(fontSizeControls).getByRole("button", {
      name: "Decrease rendered Markdown text size",
    });
    const increaseFont = within(fontSizeControls).getByRole("button", {
      name: "Increase rendered Markdown text size",
    });
    const resetFont = within(fontSizeControls).getByRole("button", {
      name: "Reset rendered Markdown text size to default",
    });
    expect(decreaseFont).toBeDisabled();
    expect(resetFont).toBeDisabled();
    expect(resetFont).toHaveTextContent("100%");

    fireEvent.click(increaseFont);
    expect(resetFont).toHaveTextContent("125%");
    expect(decreaseFont).toBeEnabled();
    expect(rendered.style.getPropertyValue("--session-file-markdown-font-size"))
      .toBe("13.75px");
    await waitFor(() => expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_LAYOUT_STORAGE_KEY) || "null",
    ).markdownFontScale).toBe(1.25));

    fireEvent.click(resetFont);
    expect(resetFont).toHaveTextContent("100%");
    expect(rendered.style.getPropertyValue("--session-file-markdown-font-size"))
      .toBe("11px");

    const rawButton = within(panel).getByRole("button", {
      name: "Show raw Markdown for README.md",
    });
    expect(rawButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(rawButton);
    expect(await within(panel).findByText((_, element) => (
      element?.tagName === "PRE" && element.textContent === markdown
    ))).toBeInTheDocument();
    expect(within(panel).queryByRole("document", {
      name: "Rendered Markdown preview",
    })).not.toBeInTheDocument();
  });

  it("offers a direct download action on each accessible file row", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("artifacts", "artifacts", "directory"),
      entry("report.txt", "report.txt", "file"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    const download = await within(panel).findByRole("link", {
      name: "Download report.txt",
    });
    expect(download).toHaveAttribute("href", "/files/download");
    expect(download).toHaveAttribute("download", "report.txt");
    expect(within(panel).queryByRole("link", { name: "Download artifacts" }))
      .not.toBeInTheDocument();
    expect(previewSessionFile).not.toHaveBeenCalled();
    expect(sessionFileDownloadUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "report.txt",
    );
  });

  it("resets rendered Markdown when selecting another file", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("README.md", "README.md", "file"),
      entry("NEXT.MD", "NEXT.MD", "file"),
    ]));
    vi.mocked(previewSessionFile).mockImplementation(async (_target, path) => (
      path === "README.md"
        ? textPreview("README.md", path, "# First document")
        : textPreview("NEXT.MD", path, "# Second document")
    ));

    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File README.md" }));
    fireEvent.click(await within(panel).findByRole("button", {
      name: "Preview README.md as rendered Markdown",
    }));
    expect(await within(panel).findByRole("heading", { name: "First document" }))
      .toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "File NEXT.MD" }));
    expect(await within(panel).findByText("# Second document")).toBeInTheDocument();
    expect(within(panel).getByRole("button", {
      name: "Preview NEXT.MD as rendered Markdown",
    })).toHaveAttribute("aria-pressed", "false");
    expect(within(panel).queryByRole("heading", { name: "Second document" }))
      .not.toBeInTheDocument();
  });

  it("does not offer rendered preview for non-Markdown or truncated files", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("notes.txt", "notes.txt", "file"),
      entry("huge.markdown", "huge.markdown", "file"),
    ]));
    vi.mocked(previewSessionFile).mockImplementation(async (_target, path) => (
      path === "notes.txt"
        ? textPreview("notes.txt", path, "# Plain text")
        : textPreview("huge.markdown", path, "# Partial Markdown", { truncated: true })
    ));

    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File notes.txt" }));
    expect(await within(panel).findByText("# Plain text")).toBeInTheDocument();
    expect(within(panel).queryByText("Preview Markdown")).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "File huge.markdown" }));
    expect(await within(panel).findByText("# Partial Markdown")).toBeInTheDocument();
    expect(within(panel).queryByText("Preview Markdown")).not.toBeInTheDocument();
  });

  it("restores the remembered rendered Markdown text size", async () => {
    window.localStorage.setItem(SESSION_FILES_LAYOUT_STORAGE_KEY, JSON.stringify({
      size: { width: 760, height: 560 },
      split: 0.4,
      markdownFontScale: 1.5,
    }));
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("README.md", "README.md", "file"),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("README.md", "README.md", "# Large preview"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(await within(panel).findByRole("button", { name: "File README.md" }));
    fireEvent.click(await within(panel).findByRole("button", {
      name: "Preview README.md as rendered Markdown",
    }));

    const rendered = await within(panel).findByRole("document", {
      name: "Rendered Markdown preview",
    });
    expect(rendered.style.getPropertyValue("--session-file-markdown-font-size"))
      .toBe("16.5px");
    expect(within(panel).getByRole("button", {
      name: "Reset rendered Markdown text size to default",
    })).toHaveTextContent("150%");
  });

  it("opens a requested terminal path directly in the preview", async () => {
    const directEntry = entry("result.txt", "result.txt", "file", {
      absolutePath: "/work/project/output/result.txt",
      terminalText: "/work/project/output/result.txt",
    });
    vi.mocked(resolveSessionFilePath).mockResolvedValue({
      kind: "file",
      root: "/work/project/output",
      path: "result.txt",
      absolutePath: "/work/project/output/result.txt",
      entry: directEntry,
    });
    let resolveInitialListing!: (value: SessionDirectoryListing) => void;
    const initialListing = new Promise<SessionDirectoryListing>((resolve) => {
      resolveInitialListing = resolve;
    });
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/work/project/output"
        ? listingAt("/work/project/output", [directEntry], "/work/project")
        : initialListing
    ));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "result.txt",
      "result.txt",
      "opened from terminal output",
      {
        root: "/work/project/output",
        absolutePath: "/work/project/output/result.txt",
        terminalText: "/work/project/output/result.txt",
      },
    ));

    renderPanel({
      openPathRequest: { id: 7, path: "/work/project/output/result.txt" },
    });
    const panel = await screen.findByRole("dialog", { name: "Files" });

    expect(await within(panel).findByText("opened from terminal output")).toBeInTheDocument();
    expect(resolveSessionFilePath).toHaveBeenCalledTimes(1);
    expect(resolveSessionFilePath).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "/work/project/output/result.txt",
      expect.any(AbortSignal),
    );
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("/work/project/output");

    // A slow response for the directory that was open at mount must not move
    // the browser away from the parent selected by the direct-path resolver.
    await act(async () => {
      resolveInitialListing(listing("", []));
    });
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("/work/project/output");
    expect(within(panel).getByText("opened from terminal output"))
      .toBeInTheDocument();
  });

  it("fuzzy-locates a nested file and opens it in its parent folder", async () => {
    const located = entry("session-guide.md", "docs/session-guide.md", "file", {
      size: 25,
    });
    vi.mocked(listSessionFiles).mockImplementation(async (_target, path) => (
      path === "docs"
        ? listing("docs", [located])
        : listing("", [entry("docs", "docs", "directory")])
    ));
    vi.mocked(searchSessionFiles).mockResolvedValue({
      root: "/work/project",
      query: "sgm",
      results: [located],
      scannedEntries: 124,
      scanLimit: 50_000,
      resultLimit: 80,
      truncated: false,
    });
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "session-guide.md",
      "docs/session-guide.md",
      "# Session guide\n",
    ));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", {
      name: "Open fuzzy file locator",
    }));
    const query = within(panel).getByRole("combobox", { name: "Fuzzy file search" });
    await waitFor(() => expect(query).toHaveFocus());
    fireEvent.change(query, { target: { value: "sgm" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Locate" }));

    expect(await within(panel).findByRole("option", { name: /session-guide\.md/ }))
      .toHaveAttribute("aria-selected", "true");
    expect(searchSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "sgm",
      false,
      expect.any(AbortSignal),
    );
    expect(within(panel).getByText(/1 match from 124 scanned entries/))
      .toBeInTheDocument();

    fireEvent.keyDown(query, { key: "Enter" });
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "docs",
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByText("# Session guide")).toBeInTheDocument();
    expect(within(panel).queryByRole("combobox", { name: "Fuzzy file search" }))
      .not.toBeInTheDocument();
  });

  it("filters descendants when nested folder search is enabled", async () => {
    const sourceFolder = entry("src", "src", "directory");
    const nestedFile = entry("settings.json", "src/settings.json", "file", {
      size: 31,
    });
    vi.mocked(listSessionFiles).mockImplementation(async (_target, path) => (
      path === "src"
        ? listing("src", [nestedFile])
        : listing("", [sourceFolder])
    ));
    vi.mocked(searchSessionFiles).mockResolvedValue({
      root: "/work/project/src",
      query: "settings",
      results: [entry("settings.json", "settings.json", "file", { size: 31 })],
      scannedEntries: 7,
      scanLimit: 50_000,
      resultLimit: 80,
      truncated: false,
    });
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "settings.json",
      "src/settings.json",
      '{"ready": true}\n',
    ));

    renderPanel();
    let panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", { name: "Folder src" }));
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "src",
      expect.any(AbortSignal),
    ));

    await waitFor(() => expect(within(panel).getByRole("button", {
      name: "Search nested folders",
    })).toBeEnabled());
    fireEvent.click(within(panel).getByRole("button", {
      name: "Search nested folders",
    }));
    expect(within(panel).getByRole("button", {
      name: "Search nested folders",
    })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(within(panel).getByLabelText("Filter files"), {
      target: { value: "settings" },
    });

    await waitFor(() => expect(searchSessionFiles).toHaveBeenCalledWith(
      {
        session: "agent",
        sessionId: "$7",
        paneId: "%3",
        root: "/work/project/src",
      },
      "settings",
      false,
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByText("./settings.json")).toBeInTheDocument();
    expect(panel).toHaveTextContent("1 nested match from 7 scanned entries.");

    fireEvent.click(within(panel).getByRole("button", { name: "File settings.json" }));
    await waitFor(() => expect(previewSessionFile).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "src/settings.json",
      expect.any(AbortSignal),
    ));
    panel = await screen.findByRole("dialog", { name: "Files" });
    expect(await within(panel).findByText('{"ready": true}')).toBeInTheDocument();
  });

  it("filters the shared recent order by CWD boundaries without recording duplicates", async () => {
    const paths = ["/work/project-old/docs", "/work/project/src", "/elsewhere", "/work/project/docs/readme.md"];
    const now = Date.now();
    window.localStorage.setItem(SESSION_FILES_RECENTS_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: { "$7": { sessionName: "agent", updatedAt: now, entries: paths.map((path, index) => ({
        kind: path.endsWith(".md") ? "file" : "directory",
        absolutePath: path, name: path.split("/").at(-1), visitedAt: now - index * 1000,
      })) } },
    }));
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalled());
    fireEvent.click(within(panel).getByRole("button", { name: "Open session file history" }));
    const all = within(panel).getByRole("region", { name: "All recent paths" });
    const cwd = within(panel).getByRole("region", { name: "Under current CWD" });
    const labels = (region: HTMLElement) => within(region).getAllByRole("button", { name: /^Open recent/ })
      .map((button) => button.getAttribute("title"));
    expect(labels(all)).toEqual(["/work/project", ...paths]);
    expect(labels(cwd)).toEqual(["/work/project", "/work/project/src", "/work/project/docs/readme.md"]);
    expect(within(cwd).queryByText("/work/project-old/docs")).toBeNull();
    fireEvent.click(within(cwd).getByRole("button", { name: "Forget recent path /work/project/src" }));
    expect(labels(all)).not.toContain("/work/project/src");
    expect(labels(cwd)).not.toContain("/work/project/src");
    const stored = JSON.parse(window.localStorage.getItem(SESSION_FILES_RECENTS_STORAGE_KEY)!);
    expect(stored.sessions["$7"].entries).toHaveLength(4);
  });

  it("remembers recent files and folders separately for the current tmux session", async () => {
    const sourceFolder = entry("src", "src", "directory");
    const notesFile = entry("notes.md", "src/notes.md", "file", { size: 24 });
    vi.mocked(listSessionFiles).mockImplementation(async (_target, path) => (
      path === "src"
        ? listing("src", [notesFile])
        : listing("", [sourceFolder])
    ));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "notes.md",
      "src/notes.md",
      "# Session notes\n",
    ));

    const first = renderPanel();
    let panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", { name: "Folder src" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "File notes.md" }));
    expect(await within(panel).findByText("# Session notes")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", {
      name: "Open session file history",
    }));
    const history = within(panel).getByRole("region", {
      name: "All recent paths",
    });
    expect(within(history).getByRole("button", {
      name: "Open recent file /work/project/src/notes.md",
    })).toBeInTheDocument();
    expect(within(history).getByRole("button", {
      name: "Open recent folder /work/project/src",
    })).toBeInTheDocument();
    expect(within(history).getByText("./src/notes.md")).toBeInTheDocument();

    const stored = JSON.parse(
      window.localStorage.getItem(SESSION_FILES_RECENTS_STORAGE_KEY) || "null",
    );
    expect(stored.version).toBe(1);
    expect(stored.sessions["$7"].entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "file",
        absolutePath: "/work/project/src/notes.md",
      }),
      expect.objectContaining({
        kind: "directory",
        absolutePath: "/work/project/src",
      }),
    ]));

    first.unmount();
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    const otherSession = renderPanel({ sessionName: "other-agent", sessionId: "$8" });
    panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", {
      name: "Open session file history",
    }));
    expect(within(panel).queryByText("notes.md")).not.toBeInTheDocument();
    otherSession.unmount();

    const reopenedEntry = entry("notes.md", "notes.md", "file", {
      absolutePath: "/work/project/src/notes.md",
      terminalText: "/work/project/src/notes.md",
    });
    vi.mocked(resolveSessionFilePath).mockResolvedValue({
      kind: "file",
      root: "/work/project/src",
      path: "notes.md",
      absolutePath: "/work/project/src/notes.md",
      entry: reopenedEntry,
    });
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/work/project/src"
        ? listingAt("/work/project/src", [reopenedEntry], "/work/project")
        : listing("", [])
    ));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "notes.md",
      "notes.md",
      "# Reopened\n",
      {
        root: "/work/project/src",
        absolutePath: "/work/project/src/notes.md",
        terminalText: "/work/project/src/notes.md",
      },
    ));

    renderPanel();
    panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", {
      name: "Open session file history",
    }));
    fireEvent.click(within(within(panel).getByRole("region", { name: "Under current CWD" })).getByRole("button", {
      name: "Open recent file /work/project/src/notes.md",
    }));
    await waitFor(() => expect(resolveSessionFilePath).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "/work/project/src/notes.md",
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByText("# Reopened")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", {
      name: "Open session file history",
    }));
    fireEvent.click(within(within(panel).getByRole("region", { name: "Under current CWD" })).getByRole("button", {
      name: "Forget recent path /work/project/src/notes.md",
    }));
    expect(within(panel).queryByRole("button", {
      name: "Open recent file /work/project/src/notes.md",
    })).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Clear" }));
    expect(within(panel).getByText("No recent paths yet")).toBeInTheDocument();
    expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_RECENTS_STORAGE_KEY) || "null",
    ).sessions["$7"]).toBeUndefined();
  });

  it("browses folders, previews text, and stages a shell-safe path", async () => {
    const root = listing("", [
      entry("src", "src", "directory"),
      entry(".env", ".env", "file"),
    ]);
    const source = listing("src", [
      entry("main file.ts", "src/main file.ts", "file"),
    ]);
    vi.mocked(listSessionFiles).mockImplementation(
      async (_target, path) => (path === "src" ? source : root),
    );
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "main file.ts",
      path: "src/main file.ts",
      absolutePath: "/work/project/src/main file.ts",
      terminalText: "'/work/project/src/main file.ts'",
      kind: "text",
      mediaType: "text/typescript",
      size: 14,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 14,
      content: "export const x = 1;",
    });
    const { onInsertPath } = renderPanel();

    const panel = await screen.findByRole("dialog", { name: "Files" });
    expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      expect.any(AbortSignal),
    );
    expect(within(panel).queryByRole("button", { name: "File .env" })).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Folder src" }));
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "src",
      expect.any(AbortSignal),
    ));
    const file = await within(panel).findByRole("button", { name: "File main file.ts" });
    fireEvent.click(file);

    expect(await within(panel).findByText("export const x = 1;")).toBeInTheDocument();
    expect(previewSessionFile).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "src/main file.ts",
      expect.any(AbortSignal),
    );
    const download = within(panel).getByRole("link", { name: "Download selected file" });
    expect(download).toHaveAttribute("href", "/files/download");
    expect(download).toHaveAttribute("download", "main file.ts");
    expect(sessionFileDownloadUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "src/main file.ts",
    );

    fireEvent.click(within(panel).getByRole("button", {
      name: "Insert server path into staged input",
    }));
    expect(onInsertPath).toHaveBeenCalledWith("'/work/project/src/main file.ts'");
    expect(within(panel).getByRole("status")).toHaveTextContent(
      "Path added to staged input",
    );

    fireEvent.click(within(panel).getByRole("button", { name: "Copy server path" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      "/work/project/src/main file.ts",
    ));
  });

  it("reveals dotfiles on demand and reports binary files without rendering content", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry(".token", ".token", "file"),
      entry("archive.bin", "archive.bin", "file", { size: 2_048 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "archive.bin",
      path: "archive.bin",
      absolutePath: "/work/project/archive.bin",
      terminalText: "/work/project/archive.bin",
      kind: "binary",
      mediaType: "application/octet-stream",
      size: 2_048,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 2_048,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    expect(within(panel).queryByRole("button", { name: "File .token" })).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Show dotfiles" }));
    expect(within(panel).getByRole("button", { name: "File .token" })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "File archive.bin" }));
    expect(await within(panel).findByText("Binary file")).toBeInTheDocument();
    expect(within(panel).getByText(/Preview is disabled/)).toBeInTheDocument();
  });

  it("offers a sandboxed webpage tab for HTML files", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("report.html", "report.html", "file", { size: 128 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      "report.html",
      "report.html",
      "<h1>Report</h1>",
      { mediaType: "text/html" },
    ));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File report.html" }));
    const webpage = await within(panel).findByRole("link", {
      name: "Open report.html as webpage",
    });
    expect(webpage).toHaveAttribute("href", "/files/html");
    expect(webpage).toHaveAttribute("target", "_blank");
    expect(webpage).toHaveAttribute("rel", "noopener noreferrer");
    expect(sessionFileHtmlUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "report.html",
    );
  });

  it("embeds a verified PDF with open and download fallbacks", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("architecture.pdf", "architecture.pdf", "file", { size: 8_192 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "architecture.pdf",
      path: "architecture.pdf",
      absolutePath: "/work/project/architecture.pdf",
      terminalText: "/work/project/architecture.pdf",
      kind: "pdf",
      mediaType: "application/pdf",
      size: 8_192,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 8_192,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File architecture.pdf" }));
    const frame = await within(panel).findByTitle("Preview of architecture.pdf");
    expect(frame).toHaveAttribute("src", "/files/pdf");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(sessionFilePdfUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "architecture.pdf",
    );
    expect(within(panel).getByRole("link", {
      name: "Open architecture.pdf in browser PDF viewer",
    })).toHaveAttribute("href", "/files/pdf");
    expect(within(panel).getByRole("link", { name: "Download selected file" }))
      .toHaveAttribute("href", "/files/download");
  });

  it("renders raster images with a full-size link and a decode failure state", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("diagram.png", "diagram.png", "file", { size: 4_096 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "diagram.png",
      path: "diagram.png",
      absolutePath: "/work/project/diagram.png",
      terminalText: "/work/project/diagram.png",
      kind: "image",
      mediaType: "image/png",
      size: 4_096,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 4_096,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File diagram.png" }));
    const image = await within(panel).findByRole("img", {
      name: "Preview of diagram.png",
    });
    expect(image).toHaveAttribute("src", "/files/image");
    expect(sessionFileImageUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "diagram.png",
    );
    expect(within(panel).getByText("Decoding image")).toBeInTheDocument();

    fireEvent.load(image);
    expect(within(panel).getByRole("link", { name: "Open diagram.png full size" }))
      .toHaveAttribute("href", "/files/image");
    expect(within(panel).getByText("Open full size")).toBeInTheDocument();
    expect(within(panel).queryByText("Decoding image")).not.toBeInTheDocument();

    fireEvent.error(image);
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "Image preview unavailable",
    );
  });

  it("renders an SVG through the sandboxed endpoint, not the raster one", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("logo.svg", "logo.svg", "file", { size: 2_048 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "logo.svg",
      path: "logo.svg",
      absolutePath: "/work/project/logo.svg",
      terminalText: "/work/project/logo.svg",
      kind: "svg",
      mediaType: "image/svg+xml",
      size: 2_048,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 2_048,
      content: "<svg></svg>",
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File logo.svg" }));
    const image = await within(panel).findByRole("img", { name: "Preview of logo.svg" });
    expect(image).toHaveAttribute("src", "/files/svg");
    expect(sessionFileSvgUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "logo.svg",
    );
    // The raster endpoint would serve it without the script sandbox.
    expect(sessionFileImageUrl).not.toHaveBeenCalled();

    fireEvent.load(image);
    expect(within(panel).getByRole("link", { name: "Open logo.svg full size" }))
      .toHaveAttribute("href", "/files/svg");
  });

  it("keeps an oversized SVG downloadable without requesting inline content", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("huge.svg", "huge.svg", "file", { size: 8 * 1_024 * 1_024 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "huge.svg",
      path: "huge.svg",
      absolutePath: "/work/project/huge.svg",
      terminalText: "/work/project/huge.svg",
      kind: "svg",
      mediaType: "image/svg+xml",
      size: 8 * 1_024 * 1_024,
      modified: 1_700_000_000,
      truncated: true,
      previewBytes: 5 * 1_024 * 1_024,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File huge.svg" }));
    expect(await within(panel).findByText("SVG is too large to preview"))
      .toBeInTheDocument();
    expect(within(panel).queryByRole("img")).not.toBeInTheDocument();
    expect(sessionFileSvgUrl).not.toHaveBeenCalled();
  });

  it("keeps oversized raster images downloadable without requesting inline content", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("huge.webp", "huge.webp", "file", { size: 40 * 1_024 * 1_024 }),
    ]));
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "huge.webp",
      path: "huge.webp",
      absolutePath: "/work/project/huge.webp",
      terminalText: "/work/project/huge.webp",
      kind: "image",
      mediaType: "image/webp",
      size: 40 * 1_024 * 1_024,
      modified: 1_700_000_000,
      truncated: true,
      previewBytes: 25 * 1_024 * 1_024,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File huge.webp" }));
    expect(await within(panel).findByText("Image is too large to preview"))
      .toBeInTheDocument();
    expect(within(panel).getByText(/Inline viewing is limited to 25 MiB/))
      .toBeInTheDocument();
    expect(within(panel).queryByRole("img")).not.toBeInTheDocument();
    expect(sessionFileImageUrl).not.toHaveBeenCalled();
    expect(within(panel).getByRole("link", { name: "Download selected file" }))
      .toHaveAttribute("href", "/files/download");
  });

  it("is movable from its title strip and closes with Escape", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    const { onClose } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const header = within(panel).getByRole("heading", { name: "Files" }).closest("header");
    expect(header).not.toBeNull();

    dispatchPointer(header!, "pointerdown", 11, 500, 100);
    dispatchPointer(header!, "pointermove", 11, 420, 150);
    expect(document.documentElement).toHaveClass("session-files-panel-moving");
    expect(panel.getAttribute("style")).toContain("--session-files-y:");
    dispatchPointer(header!, "pointerup", 11, 420, 150);
    expect(document.documentElement).not.toHaveClass("session-files-panel-moving");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("resizes the outer window by pointer and keyboard and remembers it", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const handle = within(panel).getByRole("button", {
      name: "Resize file browser window",
    });

    expect(panel).toHaveStyle({ width: "760px", height: "560px" });
    dispatchPointer(handle, "pointerdown", 21, 760, 560);
    dispatchPointer(handle, "pointermove", 21, 840, 620);
    expect(document.documentElement).toHaveClass("session-files-panel-resizing");
    expect(panel).toHaveStyle({ width: "840px", height: "620px" });
    dispatchPointer(handle, "pointerup", 21, 840, 620);
    expect(document.documentElement).not.toHaveClass("session-files-panel-resizing");

    await waitFor(() => expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_LAYOUT_STORAGE_KEY) || "null",
    ).size).toEqual({ width: 840, height: 620 }));

    fireEvent.keyDown(handle, { key: "Home" });
    expect(panel).toHaveStyle({ width: "340px", height: "260px" });
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(panel).toHaveStyle({ width: "760px", height: "560px" });
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(panel).toHaveStyle({ width: "724px", height: "548px" });
  });

  it("resizes from the left edge and bottom-left corner with the right edge anchored", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const leftEdge = within(panel).getByRole("button", {
      name: "Resize file browser from left edge",
    });
    const bottomLeft = within(panel).getByRole("button", {
      name: "Resize file browser from bottom-left corner",
    });
    const initialX = Number.parseFloat(
      panel.style.getPropertyValue("--session-files-x"),
    );
    const initialRight = initialX + 760;

    dispatchPointer(leftEdge, "pointerdown", 25, initialX, 300);
    dispatchPointer(leftEdge, "pointermove", 25, initialX - 80, 340);
    expect(document.documentElement).toHaveClass("session-files-panel-resizing-left");
    expect(panel).toHaveStyle({ width: "840px", height: "560px" });
    expect(Number.parseFloat(panel.style.getPropertyValue("--session-files-x")))
      .toBe(initialX - 80);
    dispatchPointer(leftEdge, "pointerup", 25, initialX - 80, 340);
    expect(document.documentElement).not.toHaveClass("session-files-panel-resizing");

    fireEvent.keyDown(leftEdge, { key: "ArrowRight", shiftKey: true });
    expect(panel).toHaveStyle({ width: "804px", height: "560px" });
    expect(
      Number.parseFloat(panel.style.getPropertyValue("--session-files-x")) + 804,
    ).toBe(initialRight);
    fireEvent.keyDown(leftEdge, { key: "Enter" });
    expect(panel).toHaveStyle({ width: "760px", height: "560px" });
    expect(
      Number.parseFloat(panel.style.getPropertyValue("--session-files-x")) + 760,
    ).toBe(initialRight);

    const resetX = Number.parseFloat(
      panel.style.getPropertyValue("--session-files-x"),
    );
    dispatchPointer(bottomLeft, "pointerdown", 26, resetX, 644);
    dispatchPointer(bottomLeft, "pointermove", 26, resetX - 40, 694);
    expect(document.documentElement)
      .toHaveClass("session-files-panel-resizing-bottom-left");
    expect(panel).toHaveStyle({ width: "800px", height: "610px" });
    expect(
      Number.parseFloat(panel.style.getPropertyValue("--session-files-x")) + 800,
    ).toBe(initialRight);
    dispatchPointer(bottomLeft, "pointerup", 26, resetX - 40, 694);

    await waitFor(() => expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_LAYOUT_STORAGE_KEY) || "null",
    ).size).toEqual({ width: 800, height: 610 }));
  });

  it("resizes from both top corners while anchoring the opposite edge", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const topLeft = within(panel).getByRole("button", {
      name: "Resize file browser from top-left corner",
    });
    const topRight = within(panel).getByRole("button", {
      name: "Resize file browser from top-right corner",
    });
    expect(within(panel).getByRole("button", {
      name: "Resize file browser from bottom-left corner",
    })).toBeInTheDocument();
    expect(within(panel).getByRole("button", {
      name: "Resize file browser window",
    })).toBeInTheDocument();

    const initialX = Number.parseFloat(
      panel.style.getPropertyValue("--session-files-x"),
    );
    const initialY = Number.parseFloat(
      panel.style.getPropertyValue("--session-files-y"),
    );
    const initialRight = initialX + 760;
    const initialBottom = initialY + 560;

    dispatchPointer(topLeft, "pointerdown", 27, initialX, initialY);
    dispatchPointer(topLeft, "pointermove", 27, initialX + 60, initialY + 40);
    expect(document.documentElement)
      .toHaveClass("session-files-panel-resizing-top-left");
    expect(panel).toHaveStyle({ width: "700px", height: "520px" });
    expect(Number.parseFloat(panel.style.getPropertyValue("--session-files-x")) + 700)
      .toBe(initialRight);
    expect(Number.parseFloat(panel.style.getPropertyValue("--session-files-y")) + 520)
      .toBe(initialBottom);
    dispatchPointer(topLeft, "pointerup", 27, initialX + 60, initialY + 40);
    expect(document.documentElement)
      .not.toHaveClass("session-files-panel-resizing-top-left");

    fireEvent.keyDown(topLeft, { key: "Enter" });
    expect(panel).toHaveStyle({ width: "760px", height: "560px" });
    expect(panel.style.getPropertyValue("--session-files-x")).toBe(`${initialX}px`);
    expect(panel.style.getPropertyValue("--session-files-y")).toBe(`${initialY}px`);

    fireEvent.keyDown(topRight, { key: "ArrowDown" });
    expect(panel).toHaveStyle({ width: "760px", height: "548px" });
    expect(Number.parseFloat(panel.style.getPropertyValue("--session-files-y")) + 548)
      .toBe(initialBottom);

    await waitFor(() => expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_LAYOUT_STORAGE_KEY) || "null",
    ).size).toEqual({ width: 760, height: 548 }));
  });

  it("adjusts and remembers the file-list and preview split", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const splitter = within(panel).getByRole("separator", {
      name: "Resize file list and preview",
    });

    expect(splitter).toHaveAttribute("aria-valuenow", "40");
    fireEvent.keyDown(splitter, { key: "ArrowRight" });
    expect(splitter).toHaveAttribute("aria-valuenow", "42");
    fireEvent.keyDown(splitter, { key: "ArrowRight", shiftKey: true });
    expect(splitter).toHaveAttribute("aria-valuenow", "50");
    fireEvent.keyDown(splitter, { key: "Home" });
    expect(splitter).toHaveAttribute("aria-valuenow", "18");
    fireEvent.keyDown(splitter, { key: "End" });
    expect(splitter).toHaveAttribute("aria-valuenow", "82");
    fireEvent.keyDown(splitter, { key: "Enter" });
    expect(splitter).toHaveAttribute("aria-valuenow", "40");

    dispatchPointer(splitter, "pointerdown", 31, 400, 300);
    dispatchPointer(splitter, "pointermove", 31, 476, 300);
    expect(document.documentElement).toHaveClass("session-files-panel-splitting");
    expect(splitter).toHaveAttribute("aria-valuenow", "50");
    dispatchPointer(splitter, "pointerup", 31, 476, 300);
    expect(document.documentElement).not.toHaveClass("session-files-panel-splitting");

    await waitFor(() => expect(JSON.parse(
      window.localStorage.getItem(SESSION_FILES_LAYOUT_STORAGE_KEY) || "null",
    ).split).toBeCloseTo(0.5));
    fireEvent.doubleClick(splitter);
    expect(splitter).toHaveAttribute("aria-valuenow", "40");
  });

  it("restores a saved outer size and internal split", async () => {
    window.localStorage.setItem(SESSION_FILES_LAYOUT_STORAGE_KEY, JSON.stringify({
      size: { width: 640, height: 420 },
      split: 0.65,
    }));
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    expect(panel).toHaveStyle({ width: "640px", height: "420px" });
    expect(within(panel).getByRole("separator", {
      name: "Resize file list and preview",
    })).toHaveAttribute("aria-valuenow", "65");
  });

  it("uploads picked files into the shown folder and selects the new entry", async () => {
    const uploaded = entry("notes.txt", "notes.txt", "file", { size: 8 });
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", []))
      .mockResolvedValue(listing("", [uploaded]));
    vi.mocked(uploadSessionFile).mockResolvedValue(uploaded);
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/project",
      name: "notes.txt",
      path: "notes.txt",
      absolutePath: "/work/project/notes.txt",
      terminalText: "/work/project/notes.txt",
      kind: "text",
      mediaType: "text/plain",
      size: 8,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 8,
      content: "new note",
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const picker = panel.querySelector<HTMLInputElement>("input[type='file']");
    expect(picker).not.toBeNull();
    const file = new File(["new note"], "notes.txt", { type: "text/plain" });

    fireEvent.change(picker!, { target: { files: [file] } });

    await waitFor(() => expect(uploadSessionFile).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      file,
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByText("8 B uploaded")).toBeInTheDocument();
    const uploadedRow = await within(panel).findByRole("button", { name: "File notes.txt" });
    expect(uploadedRow).toHaveAttribute("aria-pressed", "true");
    expect(await within(panel).findByText("new note")).toBeInTheDocument();
    const address = within(panel).getByLabelText("File or directory path");
    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy full path for uploaded notes.txt",
    }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      "/work/project/notes.txt",
    ));
    expect(address).toHaveValue("/work/project/notes.txt");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy relative path for uploaded notes.txt",
    }));
    await within(panel).findByText("Relative path is ready in the PATH bar");
    expect(address).toHaveValue("notes.txt");
  });

  it("accepts file drops and keeps a per-file conflict visible", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    vi.mocked(uploadSessionFile).mockRejectedValue(
      new Error("a file or directory with this name already exists"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const file = new File(["duplicate"], "existing.txt", { type: "text/plain" });
    const dataTransfer = {
      files: [file],
      items: [{ kind: "file" }],
      dropEffect: "none",
    } as unknown as DataTransfer;

    fireEvent.dragEnter(panel, { dataTransfer });
    expect(within(panel).getByText("Drop to upload")).toBeInTheDocument();
    fireEvent.drop(panel, { dataTransfer });

    await waitFor(() => expect(uploadSessionFile).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      file,
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByText(
      "a file or directory with this name already exists",
    )).toBeInTheDocument();
    expect(within(panel).getByText("0 uploaded, 1 failed.")).toBeInTheDocument();
  });

  it("creates a folder and an empty file in the shown directory", async () => {
    const created = entry("build", "build", "directory");
    const touched = entry("log.txt", "log.txt", "file", { size: 0 });
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", []))
      .mockResolvedValueOnce(listing("", [created]))
      .mockResolvedValue(listing("", [created, touched]));
    vi.mocked(createSessionFileEntry)
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce(touched);
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("log.txt", "log.txt", ""),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Create a folder here" }));
    fireEvent.change(within(panel).getByLabelText("New folder name"), {
      target: { value: "build" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(createSessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      "build",
      "directory",
    ));
    expect(await within(panel).findByRole("button", { name: "Folder build" }))
      .toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Create an empty file here" }));
    fireEvent.change(within(panel).getByLabelText("New file name"), {
      target: { value: "log.txt" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(createSessionFileEntry).toHaveBeenLastCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      "log.txt",
      "file",
    ));
    const newFile = await within(panel).findByRole("button", { name: "File log.txt" });
    expect(newFile).toHaveAttribute("aria-pressed", "true");
  });

  it("rejects names with separators before calling the API", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Create a folder here" }));
    fireEvent.change(within(panel).getByLabelText("New folder name"), {
      target: { value: "../escape" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Create" }));

    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "A name cannot contain / or navigate folders",
    );
    expect(createSessionFileEntry).not.toHaveBeenCalled();
  });

  it("renames an entry through the row action", async () => {
    const before = entry("draft.md", "draft.md", "file");
    const after = entry("final.md", "final.md", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [before]))
      .mockResolvedValue(listing("", [after]));
    vi.mocked(moveSessionFileEntry).mockResolvedValue(after);
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("final.md", "final.md", "done"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Rename draft.md" }));
    const input = within(panel).getByLabelText("New name for draft.md");
    expect(input).toHaveValue("draft.md");
    fireEvent.change(input, { target: { value: "final.md" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Rename" }));

    await waitFor(() => expect(moveSessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "draft.md",
      "final.md",
    ));
    expect(await within(panel).findByRole("button", { name: "File final.md" }))
      .toBeInTheDocument();
  });

  it("duplicates a file with a suggested copy name", async () => {
    const source = entry("report.txt", "report.txt", "file");
    const copy = entry("report copy.txt", "report copy.txt", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [source]))
      .mockResolvedValue(listing("", [source, copy]));
    vi.mocked(copySessionFileEntry).mockResolvedValue(copy);
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("report copy.txt", "report copy.txt", "body"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Duplicate report.txt" }));
    expect(within(panel).getByLabelText("Name for the copy of report.txt"))
      .toHaveValue("report copy.txt");
    fireEvent.click(within(panel).getByRole("button", { name: "Duplicate" }));

    await waitFor(() => expect(copySessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "report.txt",
      "report copy.txt",
    ));
    expect(await within(panel).findByRole("button", { name: "File report copy.txt" }))
      .toBeInTheDocument();
  });

  it("confirms before deleting and escalates a non-empty folder to a recursive delete", async () => {
    const folder = entry("logs", "logs", "directory");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [folder]))
      .mockResolvedValue(listing("", []));
    vi.mocked(deleteSessionFileEntry)
      .mockRejectedValueOnce(apiError("folder is not empty and holds 3 entries", 409))
      .mockResolvedValueOnce({
        name: "logs",
        path: "logs",
        absolutePath: "/work/project/logs",
        terminalText: "/work/project/logs",
        kind: "directory",
        symlink: false,
        removedEntries: 3,
      });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Delete logs" }));
    expect(await within(panel).findByText(/Permanently delete logs/)).toBeInTheDocument();
    expect(deleteSessionFileEntry).not.toHaveBeenCalled();

    fireEvent.click(within(panel).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "logs",
      false,
    ));
    expect(await within(panel).findByText(/Delete it and everything inside/))
      .toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Delete everything" }));
    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenLastCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "logs",
      true,
    ));
    await waitFor(() => expect(
      within(panel).queryByRole("button", { name: "Folder logs" }),
    ).not.toBeInTheDocument());
  });

  it("cancels a delete without calling the API", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("keep.txt", "keep.txt", "file"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Delete keep.txt" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));

    expect(within(panel).queryByText(/Permanently delete/)).not.toBeInTheDocument();
    expect(deleteSessionFileEntry).not.toHaveBeenCalled();
  });

  it("unlocks immediate destructive actions for this browser panel only", async () => {
    const folder = entry("logs", "logs", "directory");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [folder]))
      .mockResolvedValue(listing("", []));
    vi.mocked(deleteSessionFileEntry).mockResolvedValue({
      name: "logs",
      path: "logs",
      absolutePath: "/work/project/logs",
      terminalText: "/work/project/logs",
      kind: "directory",
      symlink: false,
      removedEntries: 3,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    const unlock = within(panel).getByRole("button", {
      name: "Unlock unsafe file actions",
    });
    expect(unlock).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(unlock);
    expect(within(panel).getByRole("button", {
      name: "Lock unsafe file actions",
    })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(within(panel).getByRole("button", { name: "Delete logs" }));
    expect(within(panel).queryByText(/Permanently delete/)).not.toBeInTheDocument();
    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "logs",
      true,
    ));

    await waitFor(() => expect(
      within(panel).queryByRole("button", { name: "Folder logs" }),
    ).not.toBeInTheDocument());
    fireEvent.click(within(panel).getByRole("button", {
      name: "Lock unsafe file actions",
    }));
    expect(within(panel).getByRole("button", {
      name: "Unlock unsafe file actions",
    })).toHaveAttribute("aria-pressed", "false");
  });

  it("relocks unsafe actions when a retained browser is backgrounded", async () => {
    const target = entry("scratch.txt", "scratch.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    const props = {
      sessionName: "agent",
      sessionId: "$7",
      paneId: "%3",
      panePath: "/work/project",
      onClose: vi.fn(),
      onBackground: vi.fn(),
      onInsertPath: vi.fn(() => true),
    };
    const view = render(<SessionFilesPanel {...props} />);
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.click(within(panel).getByRole("button", {
      name: "Unlock unsafe file actions",
    }));

    view.rerender(<SessionFilesPanel {...props} backgrounded />);
    view.rerender(<SessionFilesPanel {...props} />);
    expect(within(panel).getByRole("button", {
      name: "Unlock unsafe file actions",
    })).toHaveAttribute("aria-pressed", "false");
  });

  it("downloads checked files and folders together without clearing selection", async () => {
    const first = entry("summary.txt", "summary.txt", "file");
    const second = entry("assets", "assets", "directory");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [first, second]));
    let finishArchive!: (
      value: Awaited<ReturnType<typeof downloadSessionFileEntries>>,
    ) => void;
    vi.mocked(downloadSessionFileEntries).mockReturnValue(new Promise((resolve) => {
      finishArchive = resolve;
    }));
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select summary.txt" }));
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select assets" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Download ZIP" }));

    expect(within(panel).getByRole("button", { name: "Preparing ZIP..." }))
      .toBeDisabled();
    expect(downloadSessionFileEntries).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      ["summary.txt", "assets"],
      expect.any(AbortSignal),
    );

    const blob = new Blob(["zip"], { type: "application/zip" });
    await act(async () => {
      finishArchive({
        blob,
        name: "project-selection.zip",
        fileCount: 3,
        directoryCount: 2,
        skippedCount: 1,
        uncompressedBytes: 42,
      });
    });

    expect(await within(panel).findByText(
      "Download started: 3 files and 2 folders in project-selection.zip. 1 link or special item skipped.",
    )).toBeInTheDocument();
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
    expect(clickSpy).toHaveBeenCalledOnce();
    const anchor = clickSpy.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("project-selection.zip");
    expect(anchor.href).toBe("blob:muxdeck-archive");
    await waitFor(() => expect(URL.revokeObjectURL)
      .toHaveBeenCalledWith("blob:muxdeck-archive"));
  });

  it("keeps checked entries available when ZIP preparation fails", async () => {
    const selected = entry("large", "large", "directory");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [selected]));
    vi.mocked(downloadSessionFileEntries).mockRejectedValue(
      apiError("selection exceeds the 256 MiB uncompressed archive limit", 413),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select large" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Download ZIP" }));

    expect(await within(panel).findByText(
      "selection exceeds the 256 MiB uncompressed archive limit",
    )).toBeInTheDocument();
    expect(within(panel).getByText("1 selected")).toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("bulk deletes checked entries and reports partial failures", async () => {
    const first = entry("a.txt", "a.txt", "file");
    const second = entry("b.txt", "b.txt", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [first, second]))
      .mockResolvedValue(listing("", [second]));
    vi.mocked(deleteSessionFileEntry)
      .mockResolvedValueOnce({
        name: "a.txt",
        path: "a.txt",
        absolutePath: "/work/project/a.txt",
        terminalText: "/work/project/a.txt",
        kind: "file",
        symlink: false,
        removedEntries: 0,
      })
      .mockRejectedValueOnce(apiError("file or directory is not accessible", 403));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select a.txt" }));
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select b.txt" }));
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Delete selected" }));
    expect(await within(panel).findByText(/Permanently delete 2 items/)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenCalledTimes(2));
    expect(await within(panel).findByText("1 deleted, 1 failed.")).toBeInTheDocument();
    expect(within(panel).getByText("file or directory is not accessible"))
      .toBeInTheDocument();
  });

  it("selects every listed entry and bulk moves them into another folder", async () => {
    const first = entry("one.txt", "one.txt", "file");
    const second = entry("two.txt", "two.txt", "file");
    const target = entry("archive", "archive", "directory");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [target, first, second]))
      .mockResolvedValue(listing("", [target]));
    vi.mocked(moveSessionFileEntry)
      .mockResolvedValueOnce(entry("one.txt", "archive/one.txt", "file"))
      .mockResolvedValueOnce(entry("two.txt", "archive/two.txt", "file"));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select every listed entry" }));
    expect(within(panel).getByText("3 selected")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select archive" }));
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Move selected" }));
    fireEvent.change(within(panel).getByLabelText("Destination folder for 2 items"), {
      target: { value: "archive" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Move" }));

    await waitFor(() => expect(moveSessionFileEntry).toHaveBeenCalledTimes(2));
    expect(moveSessionFileEntry).toHaveBeenNthCalledWith(
      1,
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "one.txt",
      "archive/one.txt",
    );
    expect(moveSessionFileEntry).toHaveBeenNthCalledWith(
      2,
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "two.txt",
      "archive/two.txt",
    );
    expect(await within(panel).findByText("Moved 2 items.")).toBeInTheDocument();
  });

  it("refuses to move a folder into itself", async () => {
    const folder = entry("outer", "outer", "directory");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [folder]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Move outer" }));
    fireEvent.change(within(panel).getByLabelText("Destination folder for outer"), {
      target: { value: "outer/inner" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Move" }));

    expect(await within(panel).findByText("outer cannot be moved inside itself"))
      .toBeInTheDocument();
    expect(moveSessionFileEntry).not.toHaveBeenCalled();
  });

  it("edits a text file in place and saves it with the previewed timestamp", async () => {
    const target = entry("notes.md", "notes.md", "file", { size: 5 });
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("notes.md", "notes.md", "first"),
    );
    vi.mocked(saveSessionFileContent).mockResolvedValue({
      ...target,
      size: 6,
      modified: 1_700_000_500,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    const editor = within(panel).getByLabelText("Contents of notes.md");
    expect(editor).toHaveValue("first");
    expect(editor).toHaveAttribute("wrap", "soft");
    fireEvent.change(editor, { target: { value: "second" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saveSessionFileContent).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "notes.md",
      "second",
      1_700_000_000,
    ));
    expect(await within(panel).findByText(/Saved notes.md/)).toBeInTheDocument();
  });

  it("keeps the editor open and reports a save conflict", async () => {
    const target = entry("config.toml", "config.toml", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("config.toml", "config.toml", "old = true"),
    );
    vi.mocked(saveSessionFileContent).mockRejectedValue(
      apiError("the file changed on disk since it was opened; reload before saving", 409),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File config.toml" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit config.toml" }));
    fireEvent.change(within(panel).getByLabelText("Contents of config.toml"), {
      target: { value: "new = true" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));

    expect(await within(panel).findByText(/the file changed on disk/)).toBeInTheDocument();
    expect(within(panel).getByLabelText("Contents of config.toml"))
      .toHaveValue("new = true");
  });

  it("does not offer editing for truncated previews", async () => {
    const target = entry("huge.log", "huge.log", "file", { size: 4_000_000 });
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("huge.log", "huge.log", "head", {
        truncated: true,
        editable: false,
        size: 4_000_000,
      }),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File huge.log" }));

    expect(await within(panel).findByText("head")).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Edit huge.log" }))
      .not.toBeInTheDocument();
  });

  it("sorts entries by size and flips the direction while keeping folders first", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("assets", "assets", "directory"),
      entry("small.txt", "small.txt", "file", { size: 10 }),
      entry("large.txt", "large.txt", "file", { size: 900 }),
      entry("medium.txt", "medium.txt", "file", { size: 200 }),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    const names = () => within(panel)
      .getAllByRole("button", { name: /^(Folder|File) / })
      .map((button) => button.getAttribute("aria-label"));

    expect(names()).toEqual([
      "Folder assets",
      "File large.txt",
      "File medium.txt",
      "File small.txt",
    ]);

    fireEvent.change(within(panel).getByLabelText("Sort entries by"), {
      target: { value: "size" },
    });
    expect(names()).toEqual([
      "Folder assets",
      "File small.txt",
      "File medium.txt",
      "File large.txt",
    ]);

    fireEvent.click(within(panel).getByRole("button", { name: "Sort descending" }));
    expect(names()).toEqual([
      "Folder assets",
      "File large.txt",
      "File medium.txt",
      "File small.txt",
    ]);
  });

  it("keeps an unrelated open preview after a bulk delete", async () => {
    const open = entry("open.txt", "open.txt", "file");
    const doomed = entry("doomed.txt", "doomed.txt", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [doomed, open]))
      .mockResolvedValue(listing("", [open]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("open.txt", "open.txt", "still reading"),
    );
    vi.mocked(deleteSessionFileEntry).mockResolvedValue({
      name: "doomed.txt",
      path: "doomed.txt",
      absolutePath: "/work/project/doomed.txt",
      terminalText: "/work/project/doomed.txt",
      kind: "file",
      symlink: false,
      removedEntries: 0,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File open.txt" }));
    expect(await within(panel).findByText("still reading")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select doomed.txt" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Delete selected" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(
      within(panel).getByRole("button", { name: "File open.txt" }),
    ).toHaveAttribute("aria-pressed", "true"));
    expect(await within(panel).findByText("still reading")).toBeInTheDocument();
  });

  it("renames from F2 and asks to delete from the Delete key", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("script.sh", "script.sh", "file"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const row = within(panel).getByRole("button", { name: "File script.sh" });

    fireEvent.keyDown(row, { key: "F2" });
    expect(within(panel).getByLabelText("New name for script.sh")).toHaveValue("script.sh");

    fireEvent.keyDown(row, { key: "Delete" });
    expect(await within(panel).findByText(/Permanently delete script.sh/))
      .toBeInTheDocument();
  });

  it("refuses to upload over an unsaved edit instead of discarding it", async () => {
    const target = entry("notes.md", "notes.md", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("notes.md", "notes.md", "first"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    fireEvent.change(within(panel).getByLabelText("Contents of notes.md"), {
      target: { value: "unsaved work" },
    });

    const picker = panel.querySelector<HTMLInputElement>("input[type='file']");
    fireEvent.change(picker!, {
      target: { files: [new File(["x"], "dropped.txt", { type: "text/plain" })] },
    });

    await waitFor(() => expect(
      within(panel).getByText("Save or cancel the open edit first"),
    ).toBeInTheDocument());
    expect(uploadSessionFile).not.toHaveBeenCalled();
    expect(within(panel).getByLabelText("Contents of notes.md"))
      .toHaveValue("unsaved work");
  });

  it("unwinds one layer at a time on Escape before closing the panel", async () => {
    const target = entry("keep.txt", "keep.txt", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    const { onClose } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Create a folder here" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(panel).queryByLabelText("New folder name")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(within(panel).getByRole("button", { name: "Delete keep.txt" }));
    expect(await within(panel).findByText(/Permanently delete keep.txt/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(panel).queryByText(/Permanently delete keep.txt/)).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps an unsaved edit when Escape is pressed in the editor", async () => {
    const target = entry("notes.md", "notes.md", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("notes.md", "notes.md", "first"),
    );
    const { onClose } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    fireEvent.change(within(panel).getByLabelText("Contents of notes.md"), {
      target: { value: "unsaved work" },
    });

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).not.toHaveBeenCalled();
    expect(within(panel).getByLabelText("Contents of notes.md"))
      .toHaveValue("unsaved work");
    expect(within(panel).getByText("Choose Discard to throw these edits away"))
      .toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Discard" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("moves the rest of a selection when the destination folder is also checked", async () => {
    const target = entry("archive", "archive", "directory");
    const first = entry("one.txt", "one.txt", "file");
    const second = entry("two.txt", "two.txt", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [target, first, second]))
      .mockResolvedValue(listing("", [target]));
    vi.mocked(moveSessionFileEntry)
      .mockResolvedValueOnce(entry("one.txt", "archive/one.txt", "file"))
      .mockResolvedValueOnce(entry("two.txt", "archive/two.txt", "file"));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select every listed entry" }));
    expect(within(panel).getByText("3 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Move selected" }));
    fireEvent.change(within(panel).getByLabelText("Destination folder for 3 items"), {
      target: { value: "archive" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Move" }));

    await waitFor(() => expect(moveSessionFileEntry).toHaveBeenCalledTimes(2));
    expect(await within(panel).findByText(/Moved 2 items\./)).toBeInTheDocument();
    expect(within(panel).getByText(/1 already there or not movable here/))
      .toBeInTheDocument();
  });

  it("opens the move prompt empty and reports its refusal inline", async () => {
    const folder = entry("outer", "outer", "directory");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [folder]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "Move outer" }));
    const destination = within(panel).getByLabelText("Destination folder for outer");
    expect(destination).toHaveValue("");

    fireEvent.change(destination, { target: { value: "outer/inner" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Move" }));

    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "outer cannot be moved inside itself",
    );
    expect(within(panel).getByLabelText("Destination folder for outer"))
      .toBeInTheDocument();
    expect(moveSessionFileEntry).not.toHaveBeenCalled();
  });

  it("carries a checked entry through a rename", async () => {
    const before = entry("draft.md", "draft.md", "file");
    const other = entry("other.md", "other.md", "file");
    const after = entry("final.md", "final.md", "file");
    vi.mocked(listSessionFiles)
      .mockResolvedValueOnce(listing("", [before, other]))
      .mockResolvedValue(listing("", [after, other]));
    vi.mocked(moveSessionFileEntry).mockResolvedValue(after);
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("final.md", "final.md", "done"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select draft.md" }));
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select other.md" }));
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Rename draft.md" }));
    fireEvent.change(within(panel).getByLabelText("New name for draft.md"), {
      target: { value: "final.md" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Rename" }));

    await waitFor(() => expect(moveSessionFileEntry).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(
      within(panel).getByRole("checkbox", { name: "Select final.md" }),
    ).toBeChecked());
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();
  });

  it("keeps checked entries that the filter hides out of the select-all toggle", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("apple.txt", "apple.txt", "file"),
      entry("zebra.txt", "zebra.txt", "file"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select zebra.txt" }));
    fireEvent.change(within(panel).getByLabelText("Filter files"), {
      target: { value: "apple" },
    });
    expect(within(panel).getByText("1 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select every listed entry" }));
    expect(within(panel).getByText("2 selected")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("checkbox", { name: "Select every listed entry" }));
    expect(within(panel).getByText("1 selected")).toBeInTheDocument();
  });

  it("lets Escape reach the terminal when there is no panel layer to unwind", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("keep.txt", "keep.txt", "file"),
    ]));
    const { onClose } = renderPanel();
    await screen.findByRole("dialog", { name: "Files" });

    // The panel floats over a live terminal, so swallowing Escape here would
    // stop the pane ever receiving it.
    const outside = document.createElement("textarea");
    document.body.appendChild(outside);
    const reachedTerminal = vi.fn();
    outside.addEventListener("keydown", reachedTerminal);
    try {
      fireEvent.keyDown(outside, { key: "Escape" });
      expect(reachedTerminal).toHaveBeenCalledOnce();
      expect(reachedTerminal.mock.calls[0][0].defaultPrevented).toBe(false);
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      outside.remove();
    }
  });

  it("swallows Escape only while a panel layer is open", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", []));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const outside = document.createElement("textarea");
    document.body.appendChild(outside);
    const reachedTerminal = vi.fn();
    outside.addEventListener("keydown", reachedTerminal);

    try {
      fireEvent.click(within(panel).getByRole("button", { name: "Create a folder here" }));
      fireEvent.keyDown(outside, { key: "Escape" });

      expect(reachedTerminal).not.toHaveBeenCalled();
      expect(within(panel).queryByLabelText("New folder name")).not.toBeInTheDocument();
    } finally {
      outside.remove();
    }
  });

  it("will not reload a file underneath an unsaved edit, and saves against the timestamp the edit started from", async () => {
    const target = entry("notes.md", "notes.md", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile)
      .mockResolvedValueOnce(textPreview("notes.md", "notes.md", "MINE BASE"))
      .mockResolvedValue(textPreview("notes.md", "notes.md", "THEIRS", {
        modified: 1_700_009_999,
      }));
    vi.mocked(saveSessionFileContent).mockRejectedValue(
      apiError("the file changed on disk since it was opened", 409),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    fireEvent.change(within(panel).getByLabelText("Contents of notes.md"), {
      target: { value: "MINE EDITED" },
    });

    // Refresh is one of the paths that checks the editor first; a batch that is
    // already running is not, which is why the baseline below is pinned.
    fireEvent.click(within(panel).getByRole("button", { name: "Refresh directory" }));
    expect(within(panel).getByText("Save or cancel the open edit first"))
      .toBeInTheDocument();
    expect(previewSessionFile).toHaveBeenCalledTimes(1);

    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saveSessionFileContent).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "notes.md",
      "MINE EDITED",
      1_700_000_000,
    ));
    expect(await within(panel).findByText(/changed on disk/)).toBeInTheDocument();
    expect(within(panel).getByLabelText("Contents of notes.md"))
      .toHaveValue("MINE EDITED");
  });

  it("adopts a reloaded file when the editor has no unsaved text", async () => {
    const target = entry("notes.md", "notes.md", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile)
      .mockResolvedValueOnce(textPreview("notes.md", "notes.md", "first"))
      .mockResolvedValue(textPreview("notes.md", "notes.md", "second", {
        modified: 1_700_009_999,
      }));
    vi.mocked(saveSessionFileContent).mockResolvedValue({ ...target, size: 6 });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Refresh directory" }));

    await waitFor(() => expect(
      within(panel).getByLabelText("Contents of notes.md"),
    ).toHaveValue("second"));

    fireEvent.change(within(panel).getByLabelText("Contents of notes.md"), {
      target: { value: "second edited" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saveSessionFileContent).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "notes.md",
      "second edited",
      1_700_009_999,
    ));
  });

  it("blocks a prompt submitted after the editor was dirtied", async () => {
    const target = entry("notes.md", "notes.md", "file");
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [target]));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("notes.md", "notes.md", "first"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(within(panel).getByRole("button", { name: "File notes.md" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit notes.md" }));
    // The prompt opens while the editor is still clean.
    fireEvent.click(within(panel).getByRole("button", { name: "Create a folder here" }));
    fireEvent.change(within(panel).getByLabelText("Contents of notes.md"), {
      target: { value: "typed after opening the prompt" },
    });
    fireEvent.change(within(panel).getByLabelText("New folder name"), {
      target: { value: "build" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(
      within(panel).getByText("Save or cancel the open edit first"),
    ).toBeInTheDocument());
    expect(createSessionFileEntry).not.toHaveBeenCalled();
    expect(within(panel).getByLabelText("Contents of notes.md"))
      .toHaveValue("typed after opening the prompt");
  });

  it("returns focus to the control that opened a prompt or confirmation", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("keep.txt", "keep.txt", "file"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const frames: FrameRequestCallback[] = [];
    const scheduler = vi.spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      });

    try {
      const rename = within(panel).getByRole("button", { name: "Rename keep.txt" });
      rename.focus();
      fireEvent.click(rename);
      expect(within(panel).getByLabelText("New name for keep.txt")).toHaveFocus();

      fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
      frames.splice(0).forEach((frame) => frame(0));
      // The panel is a portal at the end of <body>, so dropping focus there
      // would restart tabbing at the top of the document.
      expect(rename).toHaveFocus();

      const remove = within(panel).getByRole("button", { name: "Delete keep.txt" });
      remove.focus();
      fireEvent.click(remove);
      expect(within(panel).getByRole("button", { name: "Cancel" })).toHaveFocus();

      fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
      frames.splice(0).forEach((frame) => frame(0));
      expect(remove).toHaveFocus();
    } finally {
      scheduler.mockRestore();
    }
  });


  it("steps above the pane working directory and back again", async () => {
    const paneListing = listing("", [entry("main.py", "main.py", "file")]);
    const parentListing = listingAt(
      "/work",
      [entry("project", "project", "directory")],
      "/",
    );
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/work" ? parentListing : paneListing
    ));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    // At the pane directory the request carries no root at all.
    expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "",
      expect.any(AbortSignal),
    );

    fireEvent.click(within(panel).getByRole("button", { name: "Go to parent directory" }));

    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3", root: "/work" },
      "",
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByRole("button", { name: "Folder project" }))
      .toBeInTheDocument();
    await waitFor(() => expect(
      within(panel).getByLabelText("File or directory path"),
    ).toHaveValue("/work"));

    fireEvent.click(within(panel).getByRole("button", { name: "Pane cwd" }));
    await waitFor(() => expect(
      within(panel).getByLabelText("File or directory path"),
    ).toHaveValue("/work/project"));
  });

  it("jumps to an absolute path typed into the address bar", async () => {
    const paneListing = listing("", [entry("main.py", "main.py", "file")]);
    const elsewhere = listingAt(
      "/etc/nginx",
      [entry("nginx.conf", "nginx.conf", "file")],
      "/etc",
    );
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/etc/nginx" ? elsewhere : paneListing
    ));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/etc/nginx" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));

    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3", root: "/etc/nginx" },
      "",
      expect.any(AbortSignal),
    ));
    expect(await within(panel).findByRole("button", { name: "File nginx.conf" }))
      .toBeInTheDocument();
    // The breadcrumb stops claiming the pane's own directory.
    await waitFor(() => expect(
      within(panel).getByRole("button", { name: "nginx" }),
    ).toBeInTheDocument());
    expect(resolveSessionFilePath).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "/etc/nginx",
      expect.any(AbortSignal),
    );
  });

  it("opens a hidden file path even when its parent listing is truncated", async () => {
    const paneListing = listing("", [entry("main.py", "main.py", "file")]);
    const directEntry = entry(".runbook.md", ".runbook.md", "file", {
      absolutePath: "/srv/data/.runbook.md",
      terminalText: "/srv/data/.runbook.md",
      hidden: true,
    });
    const truncatedParent = {
      ...listingAt("/srv/data", [], "/srv"),
      truncated: true,
      limit: 1_000,
    };
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/srv/data" ? truncatedParent : paneListing
    ));
    vi.mocked(resolveSessionFilePath).mockResolvedValue({
      kind: "file",
      root: "/srv/data",
      path: ".runbook.md",
      absolutePath: "/srv/data/.runbook.md",
      entry: directEntry,
    });
    vi.mocked(previewSessionFile).mockResolvedValue(textPreview(
      ".runbook.md",
      ".runbook.md",
      "direct file content",
      {
        root: "/srv/data",
        absolutePath: "/srv/data/.runbook.md",
        terminalText: "/srv/data/.runbook.md",
      },
    ));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/srv/data/.runbook.md" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));

    expect(await within(panel).findByText("direct file content")).toBeInTheDocument();
    expect(resolveSessionFilePath).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3" },
      "/srv/data/.runbook.md",
      expect.any(AbortSignal),
    );
    expect(previewSessionFile).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3", root: "/srv/data" },
      ".runbook.md",
      expect.any(AbortSignal),
    );
    expect(within(panel).getByText("Showing the first 1,000 entries."))
      .toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "File .runbook.md" }))
      .not.toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Hide dotfiles" }))
      .toBeInTheDocument();
    expect(within(panel).getByText("Opened .runbook.md")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Refresh directory" }));
    expect(await within(panel).findByText("direct file content")).toBeInTheDocument();
  });

  it("opens an image entered as an absolute path", async () => {
    const directEntry = entry("diagram.png", "diagram.png", "file", {
      absolutePath: "/srv/assets/diagram.png",
      terminalText: "/srv/assets/diagram.png",
      size: 4_096,
    });
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/srv/assets"
        ? listingAt("/srv/assets", [directEntry], "/srv")
        : listing("", [entry("main.py", "main.py", "file")])
    ));
    vi.mocked(resolveSessionFilePath).mockResolvedValue({
      kind: "file",
      root: "/srv/assets",
      path: "diagram.png",
      absolutePath: "/srv/assets/diagram.png",
      entry: directEntry,
    });
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/srv/assets",
      name: "diagram.png",
      path: "diagram.png",
      absolutePath: "/srv/assets/diagram.png",
      terminalText: "/srv/assets/diagram.png",
      kind: "image",
      mediaType: "image/png",
      size: 4_096,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 4_096,
      content: null,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/srv/assets/diagram.png" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));

    const image = await within(panel).findByRole("img", {
      name: "Preview of diagram.png",
    });
    expect(image).toHaveAttribute("src", "/files/image");
    expect(sessionFileImageUrl).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3", root: "/srv/assets" },
      "diagram.png",
    );
  });

  it("keeps a rejected direct path editable and leaves the current folder open", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    vi.mocked(resolveSessionFilePath).mockRejectedValue(
      apiError("file or directory no longer exists", 404),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });
    const listingCalls = vi.mocked(listSessionFiles).mock.calls.length;

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/missing/readme.md" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));

    expect(await within(panel).findByText("file or directory no longer exists"))
      .toBeInTheDocument();
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("/missing/readme.md");
    expect(within(panel).getByRole("button", { name: "File main.py" }))
      .toBeInTheDocument();
    expect(vi.mocked(listSessionFiles).mock.calls).toHaveLength(listingCalls);
  });

  it("refuses a relative path in the address bar without calling the API", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });
    const calls = vi.mocked(listSessionFiles).mock.calls.length;

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "relative/path" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));

    expect(await within(panel).findByText(
      "Enter an absolute path, starting with / or ~",
    )).toBeInTheDocument();
    // The rejected draft stays put instead of snapping back.
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("relative/path");
    expect(vi.mocked(listSessionFiles).mock.calls).toHaveLength(calls);
  });

  it("stops offering to go up once the server reports no reachable parent", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listingAt("/", [entry("etc", "etc", "directory")], null),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "Folder etc" });

    await waitFor(() => expect(
      within(panel).getByRole("button", { name: "Go to parent directory" }),
    ).toBeDisabled());
  });

  it("carries the browsed root into file operations outside the pane directory", async () => {
    const paneListing = listing("", [entry("main.py", "main.py", "file")]);
    const elsewhere = listingAt(
      "/srv/data",
      [entry("stale.log", "stale.log", "file")],
      "/srv",
    );
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/srv/data" ? elsewhere : paneListing
    ));
    vi.mocked(deleteSessionFileEntry).mockResolvedValue({
      name: "stale.log",
      path: "stale.log",
      absolutePath: "/srv/data/stale.log",
      terminalText: "/srv/data/stale.log",
      kind: "file",
      symlink: false,
      removedEntries: 0,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/srv/data" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));
    await within(panel).findByRole("button", { name: "File stale.log" });

    fireEvent.click(within(panel).getByRole("button", { name: "Delete stale.log" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(deleteSessionFileEntry).toHaveBeenCalledWith(
      { session: "agent", sessionId: "$7", paneId: "%3", root: "/srv/data" },
      "stale.log",
      false,
    ));
  });

  it("reverts an address draft on Escape without closing the panel", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    const { onClose } = renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    const address = within(panel).getByLabelText("File or directory path");
    address.focus();
    fireEvent.change(address, { target: { value: "/half-typed" } });
    fireEvent.keyDown(address, { key: "Escape" });

    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(address).toHaveValue("/work/project"));
  });

  it("keeps every keystroke typed into the address bar before the first listing settles", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const address = within(panel).getByLabelText("File or directory path") as HTMLInputElement;

    // Deliberately no settle: this is the window where a synced field let a
    // pending flush land after the keystroke and revert it.
    const seen: string[] = [];
    for (const character of "/etc") {
      fireEvent.change(address, { target: { value: address.value + character } });
      seen.push(
        (within(panel).getByLabelText("File or directory path") as HTMLInputElement).value,
      );
    }

    // Every character survives; nothing snaps back to the starting path.
    expect(seen).toEqual([
      "/work/project/",
      "/work/project/e",
      "/work/project/et",
      "/work/project/etc",
    ]);

    // The other common gesture is replacing the whole value at once.
    fireEvent.change(address, { target: { value: "/srv" } });
    await waitFor(() => expect(
      within(panel).getByLabelText("File or directory path"),
    ).toHaveValue("/srv"));
  });

  it("shows the directory it failed to open rather than the one it left", async () => {
    vi.mocked(listSessionFiles).mockImplementation(async (target) => {
      if (target.root === "/work") throw new Error("file or directory is not accessible");
      return listing("", [entry("main.py", "main.py", "file")]);
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.click(within(panel).getByRole("button", { name: "Go to parent directory" }));

    expect(await within(panel).findByText("Could not open this directory"))
      .toBeInTheDocument();
    // The address bar must not keep claiming the folder we navigated away from.
    await waitFor(() => expect(
      within(panel).getByLabelText("File or directory path"),
    ).toHaveValue("/work"));
    expect(within(panel).getByRole("button", { name: "Pane cwd" })).toBeInTheDocument();
  });

  it("drops the previous selection when the browsed root changes", async () => {
    const paneListing = listing("", [entry("README.md", "README.md", "file")]);
    const elsewhere = listingAt("/etc", [entry("hosts", "hosts", "file")], "/");
    vi.mocked(listSessionFiles).mockImplementation(async (target) => (
      target.root === "/etc" ? elsewhere : paneListing
    ));
    vi.mocked(previewSessionFile).mockResolvedValue(
      textPreview("README.md", "README.md", "pane readme"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    fireEvent.click(await within(panel).findByRole("button", { name: "File README.md" }));
    expect(await within(panel).findByText("pane readme")).toBeInTheDocument();

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/etc" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));
    await within(panel).findByRole("button", { name: "File hosts" });

    // A root-relative path means nothing under a different root, so it must not
    // be re-requested there.
    expect(vi.mocked(previewSessionFile).mock.calls.every(
      (call) => call[0].root === undefined,
    )).toBe(true);
  });

  it("names the folder that failed, not just the root it was under", async () => {
    const rooted = listingAt("/etc", [entry("nginx", "nginx", "directory")], "/");
    vi.mocked(listSessionFiles).mockImplementation(async (target, path) => {
      if (target.root === "/etc" && path === "nginx") {
        throw new Error("file or directory is not accessible");
      }
      if (target.root === "/etc") return rooted;
      return listing("", [entry("main.py", "main.py", "file")]);
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.change(within(panel).getByLabelText("File or directory path"), {
      target: { value: "/etc" },
    });
    fireEvent.click(within(panel).getByRole("button", { name: "Go" }));
    fireEvent.click(await within(panel).findByRole("button", { name: "Folder nginx" }));

    expect(await within(panel).findByText("Could not open this directory"))
      .toBeInTheDocument();
    // The breadcrumbs say etc > nginx, so the address bar must agree.
    await waitFor(() => expect(
      within(panel).getByLabelText("File or directory path"),
    ).toHaveValue("/etc/nginx"));
  });

  it("offers a way out when the directory it opened at is refused", async () => {
    vi.mocked(listSessionFiles).mockRejectedValue(
      new Error("that directory is outside the browsable area"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });

    expect(await within(panel).findByText("Could not open this directory"))
      .toBeInTheDocument();
    // Retrying a refused folder can never succeed, so it cannot be the only
    // control left; Pane cwd is absent here because this IS the pane directory.
    expect(within(panel).queryByRole("button", { name: "Pane cwd" }))
      .not.toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Go to parent directory" }))
      .toBeDisabled();

    fireEvent.click(within(panel).getByRole("button", { name: "Choose another folder" }));
    expect(within(panel).getByLabelText("File or directory path")).toHaveFocus();
  });

  it("copies row full and pane-relative paths without opening the entry", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("src", "src", "directory"),
    ]));
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "Folder src" });
    const listingCalls = vi.mocked(listSessionFiles).mock.calls.length;
    const address = within(panel).getByLabelText("File or directory path");

    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy full path for src",
    }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      "/work/project/src",
    ));
    expect(address).toHaveValue("/work/project/src");
    expect(within(panel).getByText("Full path copied")).toBeInTheDocument();
    expect(vi.mocked(listSessionFiles).mock.calls).toHaveLength(listingCalls);

    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy relative path for src",
    }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      "src",
    ));
    expect(address).toHaveValue("src");
    expect(within(panel).getByText("Relative path copied")).toBeInTheDocument();
    expect(vi.mocked(listSessionFiles).mock.calls).toHaveLength(listingCalls);
  });

  it("uses the full row path when the entry is outside the pane cwd", async () => {
    const outside = entry("report.txt", "report.txt", "file", {
      absolutePath: "/srv/data/report.txt",
      terminalText: "/srv/data/report.txt",
    });
    vi.mocked(listSessionFiles).mockResolvedValue(
      listingAt("/srv/data", [outside], "/srv"),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File report.txt" });

    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy relative path for report.txt",
    }));

    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      "/srv/data/report.txt",
    ));
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("/srv/data/report.txt");
    expect(within(panel).getByText("Outside pane cwd; full path copied"))
      .toBeInTheDocument();
  });

  it("offers the path as selectable text when the browser has no clipboard", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    // A console served over plain HTTP is not a secure context, so the async
    // clipboard is simply absent.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.click(within(panel).getByRole("button", {
      name: "Copy relative path for main.py",
    }));

    const field = await within(panel).findByLabelText(
      "Path, selected for copying",
    );
    expect(field).toHaveValue("main.py");
    await waitFor(() => expect(field).toHaveFocus());
    expect(within(panel).getByLabelText("File or directory path"))
      .toHaveValue("main.py");
    expect(within(panel).getByText("Relative path is ready in the PATH bar"))
      .toBeInTheDocument();
    // The old behaviour was an error the user could do nothing about.
    expect(within(panel).queryByText(/Clipboard access is unavailable/))
      .not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Dismiss the path to copy" }));
    expect(within(panel).queryByLabelText("Path, selected for copying"))
      .not.toBeInTheDocument();
  });

  it("offers the path when a present clipboard refuses the write", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    const writeText = vi.fn(async () => {
      throw new Error("Write permission denied.");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.click(within(panel).getByRole("button", { name: "Copy server path" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/work/project"));
    expect(await within(panel).findByLabelText("Path, selected for copying"))
      .toHaveValue("/work/project");
  });

  it("keeps the plain copy path when the clipboard works", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(
      listing("", [entry("main.py", "main.py", "file")]),
    );
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.click(within(panel).getByRole("button", { name: "Copy server path" }));

    expect(await within(panel).findByText("Path copied")).toBeInTheDocument();
    expect(within(panel).queryByLabelText("Path, selected for copying"))
      .not.toBeInTheDocument();
  });

  it("stops offering a path that no longer matches the selection", async () => {
    vi.mocked(listSessionFiles).mockResolvedValue(listing("", [
      entry("src", "src", "directory"),
      entry("main.py", "main.py", "file"),
    ]));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    renderPanel();
    const panel = await screen.findByRole("dialog", { name: "Files" });
    await within(panel).findByRole("button", { name: "File main.py" });

    fireEvent.click(within(panel).getByRole("button", { name: "Copy server path" }));
    expect(await within(panel).findByLabelText("Path, selected for copying"))
      .toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Folder src" }));

    await waitFor(() => expect(
      within(panel).queryByLabelText("Path, selected for copying"),
    ).not.toBeInTheDocument());
  });
});
