from __future__ import annotations

import codecs
import errno
import mimetypes
import os
import shlex
import shutil
import stat
import tempfile
import time
import unicodedata
import zipfile
from collections import deque
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

MAX_DIRECTORY_ENTRIES = 1_000
MAX_PREVIEW_BYTES = 1 * 1024 * 1024
MAX_IMAGE_PREVIEW_BYTES = 25 * 1024 * 1024
MAX_PDF_PREVIEW_BYTES = 50 * 1024 * 1024
# HTML is rendered in an isolated browser document. Keep the response bounded
# so opening a generated report cannot turn into an unbounded file transfer.
MAX_HTML_PREVIEW_BYTES = 30 * 1024 * 1024
MAX_SVG_PREVIEW_BYTES = 5 * 1024 * 1024
PDF_HEADER_SCAN_BYTES = 1_024
MAX_FILE_UPLOAD_BYTES = 12 * 1024 * 1024
MAX_FILE_NAME_BYTES = 255
MAX_RELATIVE_PATH_LENGTH = 4_096
MAX_RELATIVE_PATH_PARTS = 128
MAX_TEXT_WRITE_BYTES = 1 * 1024 * 1024
# Every content byte can become a six-byte \uXXXX escape, so the JSON body
# that carries a maximum-size edit needs headroom over the content cap.
MAX_TEXT_WRITE_BODY_BYTES = 6 * MAX_TEXT_WRITE_BYTES + 4096
MAX_COPY_BYTES = 256 * 1024 * 1024
MAX_RECURSIVE_DELETE_ENTRIES = 20_000
MAX_FILE_SEARCH_QUERY_LENGTH = 200
MAX_FILE_SEARCH_RESULTS = 80
MAX_FILE_SEARCH_ENTRIES = 50_000
MAX_FILE_SEARCH_DEPTH = 32
MAX_FILE_SEARCH_SECONDS = 1.5
MAX_FILE_ARCHIVE_SELECTION = 1_000
MAX_FILE_ARCHIVE_ENTRIES = 10_000
MAX_FILE_ARCHIVE_BYTES = 256 * 1024 * 1024
FILE_ARCHIVE_COPY_CHUNK_BYTES = 256 * 1024

NEW_DIRECTORY_MODE = 0o700
NEW_FILE_MODE = 0o600

ENTRY_KINDS = ("directory", "file")

# These trees remain searchable, but only after ordinary project directories.
# A dependency cache should not consume the whole bounded scan before source
# and documentation folders have been considered.
DEFERRED_SEARCH_DIRECTORIES = frozenset(
    {
        "__pycache__",
        ".cache",
        ".git",
        ".hg",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        ".svn",
        ".tox",
        ".venv",
        "build",
        "coverage",
        "dist",
        "node_modules",
        "target",
        "vendor",
    }
)

# The browser starts at the live pane working directory but may be pointed
# anywhere inside this boundary. It exists so an operator can narrow the reach
# of the whole feature in one place; the default allows the same files the tmux
# owner could already read and write from the shell.
DEFAULT_BROWSE_BOUNDARY = "/"

# True where shutil walks a tree with openat()-style calls, which is also the
# condition for its dir_fd parameter being usable.
RMTREE_IS_FD_RELATIVE = shutil.rmtree.avoids_symlink_attacks


class FileBrowserPathOutsideRootError(PermissionError):
    pass


class FileBrowserUnsupportedFileError(ValueError):
    pass


class FileBrowserUnsupportedImageError(ValueError):
    pass


class FileBrowserImageTooLargeError(ValueError):
    pass


class FileBrowserUnsupportedPdfError(ValueError):
    pass


class FileBrowserPdfTooLargeError(ValueError):
    pass


class FileBrowserUnsupportedHtmlError(ValueError):
    pass


class FileBrowserHtmlTooLargeError(ValueError):
    pass


class FileBrowserUnsupportedSvgError(ValueError):
    pass


class FileBrowserSvgTooLargeError(ValueError):
    pass


class FileBrowserContentTooLargeError(ValueError):
    """A file body exceeds the limit for the requested operation."""


class FileBrowserArchiveLimitError(ValueError):
    """A requested bulk archive exceeds a bounded resource limit."""


class FileBrowserDestinationExistsError(FileExistsError):
    pass


class FileBrowserDirectoryNotEmptyError(OSError):
    pass


class FileBrowserPartialDeleteError(OSError):
    """A recursive delete removed some entries before failing."""


class FileBrowserConflictError(ValueError):
    """The stored file changed since the client read it."""


@dataclass(frozen=True)
class FileBrowserDownload:
    path: Path
    name: str


@dataclass(frozen=True)
class FileBrowserArchive:
    path: Path
    name: str
    size: int
    file_count: int
    directory_count: int
    skipped_count: int
    uncompressed_size: int


@dataclass(frozen=True)
class FileBrowserImagePreview:
    path: Path
    name: str
    media_type: str


@dataclass(frozen=True)
class FileBrowserPdfPreview:
    path: Path
    name: str


@dataclass(frozen=True)
class FileBrowserHtmlPreview:
    path: Path
    name: str


@dataclass(frozen=True)
class FileBrowserSvgPreview:
    path: Path
    name: str


def resolve_browse_boundary(configured: str | None = None) -> Path:
    """Validate the configured limit on how far the browser may be pointed.

    Called once at startup so a misconfigured boundary fails the process rather
    than silently widening or narrowing what the browser can reach.
    """
    value = configured if configured is not None else os.environ.get(
        "MUXDECK_FILE_BROWSER_ROOT",
        DEFAULT_BROWSE_BOUNDARY,
    )
    if not isinstance(value, str) or not value.strip():
        raise ValueError("file browser root must be a non-empty absolute path")
    candidate = Path(value.strip()).expanduser()
    if not candidate.is_absolute():
        raise ValueError("file browser root must be an absolute path")
    resolved = candidate.resolve(strict=True)
    if not stat.S_ISDIR(resolved.stat().st_mode):
        raise NotADirectoryError("file browser root is not a directory")
    return resolved


def resolve_browse_root(value: str, boundary: Path) -> Path:
    """Validate a caller-supplied absolute directory to browse."""
    if not isinstance(value, str):
        raise TypeError("root must be a string")
    trimmed = value.strip()
    if not trimmed:
        raise ValueError("root is required")
    if "\x00" in trimmed:
        raise ValueError("root cannot contain a null byte")
    if len(trimmed) > MAX_RELATIVE_PATH_LENGTH:
        raise ValueError("root is too long")
    candidate = Path(trimmed).expanduser()
    if not candidate.is_absolute():
        raise ValueError("root must be an absolute path")
    # Decided before the strict resolve below: letting the filesystem answer
    # first makes the differing errors for missing, not-a-directory, and
    # unreadable map out the structure of everything past the boundary.
    # realpath follows symlinks as far as they exist and never raises, so a
    # path that leaves the boundary only by traversing a link inside it is
    # caught here too, and no resolved outside path reaches the error text.
    if not _is_within(boundary, Path(os.path.realpath(candidate, strict=False))):
        raise FileBrowserPathOutsideRootError(
            "that directory is outside the browsable area"
        )
    try:
        resolved = candidate.resolve(strict=True)
    except (RuntimeError, OSError) as error:
        if isinstance(error, OSError) and error.errno != errno.ELOOP:
            raise
        raise FileBrowserPathOutsideRootError(
            "root cannot be resolved safely"
        ) from error
    if not _is_within(boundary, resolved):
        raise FileBrowserPathOutsideRootError(
            "that directory is outside the browsable area"
        )
    if not stat.S_ISDIR(resolved.stat().st_mode):
        raise NotADirectoryError("root is not a directory")
    return resolved


def resolve_browse_target(value: str, boundary: Path) -> dict[str, object]:
    """Resolve an absolute address-bar target as a directory or regular file."""
    if not isinstance(value, str):
        raise TypeError("path must be a string")
    trimmed = value.strip()
    if not trimmed:
        raise ValueError("path is required")
    if "\x00" in trimmed:
        raise ValueError("path cannot contain a null byte")
    if len(trimmed) > MAX_RELATIVE_PATH_LENGTH:
        raise ValueError("path is too long")
    candidate = Path(trimmed).expanduser()
    if not candidate.is_absolute():
        raise ValueError("path must be an absolute path")
    unresolved_target = Path(os.path.realpath(candidate, strict=False))
    if not _is_within(boundary, unresolved_target):
        raise FileBrowserPathOutsideRootError(
            "that path is outside the browsable area"
        )
    try:
        resolved = candidate.resolve(strict=True)
    except (RuntimeError, OSError) as error:
        if isinstance(error, OSError) and error.errno != errno.ELOOP:
            raise
        raise FileBrowserPathOutsideRootError(
            "path cannot be resolved safely"
        ) from error
    if not _is_within(boundary, resolved):
        raise FileBrowserPathOutsideRootError(
            "that path is outside the browsable area"
        )
    target_stat = resolved.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        return {
            "kind": "directory",
            "root": str(resolved),
            "path": "",
            "absolutePath": str(resolved),
            "entry": None,
        }
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError(
            "path is not a regular file or directory"
        )

    display_root = candidate.parent.resolve(strict=True)
    if not _is_within(boundary, display_root):
        raise FileBrowserPathOutsideRootError(
            "that path is outside the browsable area"
        )
    parts = (candidate.name,)
    entry = _stat_entry_payload(
        display_root,
        parts,
        target_stat,
        symlink=candidate.is_symlink(),
    )
    return {
        "kind": "file",
        "root": str(display_root),
        "path": candidate.name,
        "absolutePath": entry["absolutePath"],
        "entry": entry,
    }


def browsable_parent(root_path: str, boundary: Path) -> str | None:
    """The directory above ``root_path``, when the boundary still contains it."""
    display_root = Path(root_path)
    parent = display_root.parent
    if parent == display_root:
        return None
    try:
        resolved_parent = parent.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not _is_within(boundary, resolved_parent):
        return None
    return str(parent)


def _relative_parts(value: str) -> tuple[str, ...]:
    if not isinstance(value, str):
        raise TypeError("path must be a string")
    if len(value) > MAX_RELATIVE_PATH_LENGTH:
        raise ValueError("path is too long")
    if "\x00" in value:
        raise ValueError("path cannot contain a null byte")
    if value in {"", "."}:
        return ()

    path = PurePosixPath(value)
    if path.is_absolute():
        raise ValueError("path must be relative to the pane working directory")
    if len(path.parts) > MAX_RELATIVE_PATH_PARTS:
        raise ValueError("path has too many components")
    if any(part in {"", ".", ".."} for part in path.parts):
        raise ValueError("path cannot navigate outside the directory being browsed")
    if any(len(part.encode("utf-8")) > MAX_FILE_NAME_BYTES for part in path.parts):
        raise ValueError(
            f"each path component must be {MAX_FILE_NAME_BYTES} UTF-8 bytes or fewer"
        )
    return path.parts


def _is_within(root: Path, target: Path) -> bool:
    return target == root or root in target.parents


def _resolve_root(
    root_path: str,
    boundary: Path | None,
) -> tuple[Path, Path]:
    display_root = Path(root_path)
    if not display_root.is_absolute():
        raise ValueError("the directory being browsed must be absolute")
    try:
        resolved_root = display_root.resolve(strict=True)
    except (RuntimeError, OSError) as error:
        if isinstance(error, OSError) and error.errno != errno.ELOOP:
            raise
        raise FileBrowserPathOutsideRootError(
            "the directory being browsed cannot be resolved safely"
        ) from error
    # Re-checked here, on the same resolution the operation goes on to use.
    # Validating the root once at the edge and re-resolving it later leaves a
    # window in which the directory can be swapped for a symlink pointing out
    # of the boundary; it also let a pane working directory outside the
    # boundary be browsed without ever being checked at all.
    if boundary is not None and not _is_within(boundary, resolved_root):
        raise FileBrowserPathOutsideRootError(
            "that directory is outside the browsable area"
        )
    if not stat.S_ISDIR(resolved_root.stat().st_mode):
        raise NotADirectoryError("the directory being browsed is not a directory")
    return display_root, resolved_root


def _resolve_target(
    root_path: str,
    relative_path: str,
    boundary: Path | None,
) -> tuple[Path, Path, Path, tuple[str, ...]]:
    display_root, resolved_root = _resolve_root(root_path, boundary)
    parts = _relative_parts(relative_path)
    try:
        resolved_target = resolved_root.joinpath(*parts).resolve(strict=True)
    except (RuntimeError, OSError) as error:
        if isinstance(error, OSError) and error.errno != errno.ELOOP:
            raise
        raise FileBrowserPathOutsideRootError(
            "path cannot be resolved safely"
        ) from error
    if not _is_within(resolved_root, resolved_target):
        raise FileBrowserPathOutsideRootError(
            "path resolves outside the pane working directory"
        )
    return display_root, resolved_root, resolved_target, parts


def _resolve_parent(
    root_path: str,
    relative_path: str,
    boundary: Path | None,
) -> tuple[Path, Path, Path, tuple[str, ...]]:
    """Resolve the parent directory of ``relative_path`` without following its
    final component.

    Renames, deletes, and writes must act on the named entry itself rather than
    on whatever a symlink points at, so the last component stays unresolved and
    every operation runs against the parent directory descriptor.
    """
    parts = _relative_parts(relative_path)
    if not parts:
        raise ValueError("path must name an entry inside the directory being browsed")
    display_root, resolved_root = _resolve_root(root_path, boundary)
    try:
        resolved_parent = resolved_root.joinpath(*parts[:-1]).resolve(strict=True)
    except (RuntimeError, OSError) as error:
        if isinstance(error, OSError) and error.errno != errno.ELOOP:
            raise
        raise FileBrowserPathOutsideRootError(
            "path cannot be resolved safely"
        ) from error
    if not _is_within(resolved_root, resolved_parent):
        raise FileBrowserPathOutsideRootError(
            "path resolves outside the pane working directory"
        )
    if not stat.S_ISDIR(resolved_parent.stat().st_mode):
        raise NotADirectoryError("path is not inside a directory")
    return display_root, resolved_root, resolved_parent, parts


def _relative_text(parts: tuple[str, ...]) -> str:
    return "/".join(parts)


def _path_payload(display_root: Path, parts: tuple[str, ...]) -> dict[str, str]:
    display_path = display_root.joinpath(*parts)
    return {
        "path": _relative_text(parts),
        "absolutePath": str(display_path),
        "terminalText": shlex.quote(str(display_path)),
    }


def _preserved_mode(entry_stat: os.stat_result) -> int:
    """Permission bits to reuse for a file this process creates.

    setuid, setgid, and the sticky bit are dropped: the new inode is owned by
    the server's user, so copying those bits from the source would hand a local
    attacker an executable running as that user.
    """
    return stat.S_IMODE(entry_stat.st_mode) & 0o777


def _stat_kind(mode: int) -> str:
    if stat.S_ISDIR(mode):
        return "directory"
    if stat.S_ISREG(mode):
        return "file"
    return "other"


def _entry_payload(
    display_root: Path,
    parts: tuple[str, ...],
    *,
    kind: str,
    size: int | None,
    modified: float | None,
    symlink: bool,
    accessible: bool = True,
) -> dict[str, object]:
    name = parts[-1] if parts else ""
    return {
        "name": name,
        "kind": kind,
        "size": size,
        "modified": modified,
        "hidden": name.startswith("."),
        "symlink": symlink,
        "accessible": accessible,
        **_path_payload(display_root, parts),
    }


def _stat_entry_payload(
    display_root: Path,
    parts: tuple[str, ...],
    entry_stat: os.stat_result,
    *,
    symlink: bool = False,
) -> dict[str, object]:
    kind = _stat_kind(entry_stat.st_mode)
    return _entry_payload(
        display_root,
        parts,
        kind=kind,
        size=entry_stat.st_size if kind == "file" else None,
        modified=entry_stat.st_mtime,
        symlink=symlink,
    )


def _open_directory(target: Path) -> int:
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0)
    return os.open(target, flags)


def _raster_image_media_type(target: Path) -> str | None:
    with target.open("rb") as handle:
        header = handle.read(64)

    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if (
        len(header) >= 12
        and header.startswith(b"RIFF")
        and header[8:12] == b"WEBP"
    ):
        return "image/webp"
    if header.startswith(b"BM"):
        return "image/bmp"
    if header.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    if len(header) >= 16 and header[4:8] == b"ftyp":
        brands = {header[8:12]}
        brands.update(
            header[offset : offset + 4]
            for offset in range(16, len(header) - 3, 4)
        )
        if brands & {b"avif", b"avis"}:
            return "image/avif"
    return None


def _is_pdf(target: Path) -> bool:
    with target.open("rb") as handle:
        header = handle.read(PDF_HEADER_SCAN_BYTES)
    marker = header.find(b"%PDF-")
    if marker < 0:
        return False
    version = header[marker + 5 : marker + 8]
    return (
        len(version) == 3
        and version[:1].isdigit()
        and version[1:2] == b"."
        and version[2:].isdigit()
    )


def _entry_name(value: str, label: str = "filename") -> str:
    if not isinstance(value, str):
        raise TypeError(f"{label} must be a string")
    if not value:
        raise ValueError(f"{label} is required")
    if value in {".", ".."}:
        raise ValueError(f"{label} must name a file")
    if "/" in value or "\\" in value:
        raise ValueError(f"{label} cannot contain path separators")
    if "\x00" in value or any(
        ord(character) < 32 or ord(character) == 127 for character in value
    ):
        raise ValueError(f"{label} cannot contain control characters")
    if len(value.encode("utf-8")) > MAX_FILE_NAME_BYTES:
        raise ValueError(
            f"{label} must be {MAX_FILE_NAME_BYTES} UTF-8 bytes or fewer"
        )
    return value


# Retained for callers and tests that predate the shared new-entry validator.
_upload_name = _entry_name


@dataclass(frozen=True)
class _TreeCount:
    """How many entries a subtree holds, and how much of it could be read."""

    total: int
    capped: bool
    incomplete: bool

    def describe(self) -> str:
        entries = f"{self.total:,} entr{'y' if self.total == 1 else 'ies'}"
        if self.capped:
            return f"more than {self.total - 1:,} entries"
        return f"at least {entries}" if self.incomplete else entries


def _count_tree_entries(target: Path, limit: int) -> _TreeCount:
    """Count entries below ``target``, stopping once ``limit`` is exceeded.

    Directories that cannot be read are reported through ``incomplete`` rather
    than silently lowering the total, so a caller never treats an unreadable
    subtree as an exact measurement.
    """
    total = 0
    incomplete = False
    pending = [target]
    while pending:
        current = pending.pop()
        try:
            with os.scandir(current) as scanner:
                for child in scanner:
                    total += 1
                    if total > limit:
                        return _TreeCount(total, True, incomplete)
                    try:
                        if child.is_dir(follow_symlinks=False):
                            pending.append(Path(child.path))
                    except OSError:
                        incomplete = True
        except OSError:
            incomplete = True
    return _TreeCount(total, False, incomplete)


def _remove_tree(
    name: str,
    target: Path,
    directory_descriptor: int,
    expected_entries: int,
) -> None:
    """Delete a directory tree, preferring the descriptor-relative walk.

    Passing the already-validated parent descriptor keeps the traversal off the
    path namespace, so a directory component swapped for a symlink after
    validation cannot redirect the delete.

    A failure is only reported as a partial delete when something was actually
    removed. A tree that could not be touched at all re-raises the original
    error, so the caller still gets its accurate status and message instead of
    being sent to hunt for damage that never happened.
    """
    try:
        if RMTREE_IS_FD_RELATIVE:
            shutil.rmtree(name, dir_fd=directory_descriptor)
        else:
            shutil.rmtree(target)
    except OSError as error:
        if not target.exists():
            raise
        remaining = _count_tree_entries(target, expected_entries)
        if not remaining.capped and remaining.total >= expected_entries:
            raise
        raise FileBrowserPartialDeleteError(
            "the folder was only partly deleted; some entries could not be "
            "removed. Reload the folder to see what is left."
        ) from error


def _directory_is_empty(target: Path) -> bool:
    with os.scandir(target) as scanner:
        return next(scanner, None) is None


def list_directory(
    root_path: str,
    relative_path: str = "",
    *,
    boundary: Path | None,
) -> dict[str, object]:
    display_root, resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    if not stat.S_ISDIR(target.stat().st_mode):
        raise NotADirectoryError("path is not a directory")

    entries: list[dict[str, object]] = []
    truncated = False
    for child in target.iterdir():
        if len(entries) >= MAX_DIRECTORY_ENTRIES:
            truncated = True
            break

        child_parts = (*parts, child.name)
        is_symlink = child.is_symlink()
        accessible = True
        kind = "other"
        size: int | None = None
        modified: float | None = None
        try:
            resolved_child = child.resolve(strict=True)
            if not _is_within(resolved_root, resolved_child):
                accessible = False
            else:
                child_stat = resolved_child.stat()
                modified = child_stat.st_mtime
                if stat.S_ISDIR(child_stat.st_mode):
                    kind = "directory"
                elif stat.S_ISREG(child_stat.st_mode):
                    kind = "file"
                    size = child_stat.st_size
                else:
                    accessible = False
        except (OSError, RuntimeError):
            accessible = False

        entries.append(
            _entry_payload(
                display_root,
                child_parts,
                kind=kind,
                size=size,
                modified=modified,
                symlink=is_symlink,
                accessible=accessible,
            )
        )

    entries.sort(
        key=lambda entry: (
            entry["kind"] != "directory",
            str(entry["name"]).casefold(),
            str(entry["name"]),
        )
    )
    return {
        "root": str(display_root),
        **_path_payload(display_root, parts),
        "entries": entries,
        "truncated": truncated,
        "limit": MAX_DIRECTORY_ENTRIES,
        # Describes the root itself, not the folder currently shown, so the
        # caller knows whether stepping above this root is permitted at all.
        "rootParent": (
            browsable_parent(str(display_root), boundary)
            if boundary is not None
            else None
        ),
    }


def _normalize_search_text(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value)
    separated: list[str] = []
    for index, character in enumerate(decomposed):
        previous = decomposed[index - 1] if index > 0 else ""
        following = decomposed[index + 1] if index + 1 < len(decomposed) else ""
        if (
            character.isupper()
            and previous.isalnum()
            and (
                previous.islower()
                or previous.isdigit()
                or (previous.isupper() and following.islower())
            )
        ):
            separated.append(" ")
        separated.append(character.casefold())
    comparable = "".join(
        character if character.isalnum() else " "
        for character in separated
        if not unicodedata.combining(character)
    )
    return " ".join(comparable.split())


def _fuzzy_token_score(token: str, candidate: str) -> int | None:
    if not token or not candidate:
        return None
    if candidate == token:
        return 5_000
    if candidate.startswith(token):
        return 4_000 - (len(candidate) - len(token))

    substring_index = candidate.find(token)
    if substring_index >= 0:
        boundary_bonus = (
            300
            if substring_index == 0 or candidate[substring_index - 1] == " "
            else 0
        )
        return (
            3_000
            + boundary_bonus
            - substring_index * 3
            - (len(candidate) - len(token))
        )

    token_index = 0
    previous_match = -2
    score = 1_000
    for candidate_index, character in enumerate(candidate):
        if character != token[token_index]:
            continue
        score += 45 if candidate_index == previous_match + 1 else 12
        if candidate_index == 0 or candidate[candidate_index - 1] == " ":
            score += 35
        score -= max(0, candidate_index - previous_match - 1) * 2
        previous_match = candidate_index
        token_index += 1
        if token_index == len(token):
            return score - max(0, len(candidate) - len(token))
    return None


def _file_search_score(tokens: tuple[str, ...], name: str, path: str) -> int | None:
    fields = (_normalize_search_text(name), _normalize_search_text(path))
    score = 0
    for token in tokens:
        best: int | None = None
        for field_index, field in enumerate(fields):
            field_score = _fuzzy_token_score(token, field)
            if field_score is None:
                continue
            weighted = field_score + (2_200 if field_index == 0 else 0)
            best = weighted if best is None else max(best, weighted)
        if best is None:
            return None
        score += best
    return score


def search_files(
    root_path: str,
    query: str,
    *,
    include_hidden: bool = False,
    boundary: Path | None,
) -> dict[str, object]:
    """Fuzzy-locate files and folders under a bounded browser root.

    The walk is breadth-first, does not follow symlinks, and defers common
    dependency/build trees until ordinary project folders have been searched.
    Fixed depth, entry, result, and wall-clock limits keep a locator request
    from turning into an unbounded host scan.
    """
    if not isinstance(query, str):
        raise TypeError("query must be a string")
    trimmed_query = query.strip()
    if not trimmed_query:
        raise ValueError("query is required")
    if len(trimmed_query) > MAX_FILE_SEARCH_QUERY_LENGTH:
        raise ValueError(
            f"query must be {MAX_FILE_SEARCH_QUERY_LENGTH} characters or fewer"
        )
    if any(ord(character) < 32 or ord(character) == 127 for character in query):
        raise ValueError("query cannot contain control characters")
    if not isinstance(include_hidden, bool):
        raise TypeError("include_hidden must be a boolean")

    tokens = tuple(_normalize_search_text(trimmed_query).split())
    if not tokens:
        raise ValueError("query must contain letters or numbers")

    display_root, resolved_root = _resolve_root(root_path, boundary)
    ordinary: deque[tuple[Path, tuple[str, ...], int]] = deque(
        [(resolved_root, (), 0)]
    )
    deferred: deque[tuple[Path, tuple[str, ...], int]] = deque()
    candidates: list[tuple[int, dict[str, object]]] = []
    scanned_entries = 0
    incomplete = False
    stopped = False
    deadline = time.monotonic() + MAX_FILE_SEARCH_SECONDS

    while (ordinary or deferred) and not stopped:
        directory, directory_parts, depth = (
            ordinary.popleft() if ordinary else deferred.popleft()
        )
        try:
            current_directory = directory.resolve(strict=True)
            if not _is_within(resolved_root, current_directory):
                incomplete = True
                continue
            names: list[str] = []
            with os.scandir(current_directory) as scanner:
                for child in scanner:
                    if scanned_entries + len(names) >= MAX_FILE_SEARCH_ENTRIES:
                        incomplete = True
                        stopped = True
                        break
                    if time.monotonic() >= deadline:
                        incomplete = True
                        stopped = True
                        break
                    names.append(child.name)
        except (OSError, RuntimeError):
            incomplete = True
            continue

        names.sort(key=lambda value: (value.casefold(), value))
        for name in names:
            if time.monotonic() >= deadline:
                incomplete = True
                stopped = True
                break
            scanned_entries += 1
            if not include_hidden and name.startswith("."):
                continue
            parts = (*directory_parts, name)
            relative_path = _relative_text(parts)
            if (
                len(relative_path) > MAX_RELATIVE_PATH_LENGTH
                or len(parts) > MAX_RELATIVE_PATH_PARTS
            ):
                incomplete = True
                continue

            child_path = current_directory / name
            try:
                # Symlink targets are intentionally absent from recursive
                # results. They remain visible in ordinary directory listings.
                if child_path.is_symlink():
                    continue
                resolved_child = child_path.resolve(strict=True)
                if not _is_within(resolved_root, resolved_child):
                    incomplete = True
                    continue
                child_stat = resolved_child.stat()
            except (OSError, RuntimeError):
                incomplete = True
                continue

            kind = _stat_kind(child_stat.st_mode)
            if kind not in ENTRY_KINDS:
                continue
            match_score = _file_search_score(tokens, name, relative_path)
            if match_score is not None:
                candidates.append(
                    (
                        match_score,
                        _stat_entry_payload(
                            display_root,
                            parts,
                            child_stat,
                        ),
                    )
                )

            if kind != "directory":
                continue
            if depth >= MAX_FILE_SEARCH_DEPTH:
                incomplete = True
                continue
            destination = (
                deferred
                if name.casefold() in DEFERRED_SEARCH_DIRECTORIES
                else ordinary
            )
            destination.append((resolved_child, parts, depth + 1))

    candidates.sort(
        key=lambda item: (
            -item[0],
            item[1]["kind"] != "file",
            len(str(item[1]["path"])),
            str(item[1]["path"]).casefold(),
            str(item[1]["path"]),
        )
    )
    result_limited = len(candidates) > MAX_FILE_SEARCH_RESULTS
    return {
        "root": str(display_root),
        "query": trimmed_query,
        "results": [entry for _, entry in candidates[:MAX_FILE_SEARCH_RESULTS]],
        "scannedEntries": scanned_entries,
        "scanLimit": MAX_FILE_SEARCH_ENTRIES,
        "resultLimit": MAX_FILE_SEARCH_RESULTS,
        "truncated": incomplete or result_limited,
    }


def preview_file(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> dict[str, object]:
    display_root, resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")

    image_media_type = _raster_image_media_type(target)
    if image_media_type is not None:
        return {
            "root": str(display_root),
            **_path_payload(display_root, parts),
            "name": target.name,
            "kind": "image",
            "mediaType": image_media_type,
            "size": target_stat.st_size,
            "modified": target_stat.st_mtime,
            "truncated": target_stat.st_size > MAX_IMAGE_PREVIEW_BYTES,
            "previewBytes": min(target_stat.st_size, MAX_IMAGE_PREVIEW_BYTES),
            "content": None,
            "editable": False,
        }

    if _is_pdf(target):
        return {
            "root": str(display_root),
            **_path_payload(display_root, parts),
            "name": target.name,
            "kind": "pdf",
            "mediaType": "application/pdf",
            "size": target_stat.st_size,
            "modified": target_stat.st_mtime,
            "truncated": target_stat.st_size > MAX_PDF_PREVIEW_BYTES,
            "previewBytes": min(target_stat.st_size, MAX_PDF_PREVIEW_BYTES),
            "content": None,
            "editable": False,
        }

    if Path(parts[-1]).suffix.casefold() == ".svg":
        with target.open("rb") as handle:
            svg_bytes = handle.read(MAX_SVG_PREVIEW_BYTES + 1)
        svg_truncated = len(svg_bytes) > MAX_SVG_PREVIEW_BYTES
        svg_text: str | None = None
        if not svg_truncated:
            try:
                svg_text = svg_bytes.decode("utf-8")
            except UnicodeDecodeError:
                svg_text = None
        return {
            "root": str(display_root),
            **_path_payload(display_root, parts),
            "name": target.name,
            "kind": "svg",
            "mediaType": "image/svg+xml",
            "size": target_stat.st_size,
            "modified": target_stat.st_mtime,
            "truncated": svg_truncated,
            "previewBytes": min(target_stat.st_size, MAX_SVG_PREVIEW_BYTES),
            "content": svg_text,
            "editable": False,
        }

    with target.open("rb") as handle:
        content = handle.read(MAX_PREVIEW_BYTES + 1)
    truncated = len(content) > MAX_PREVIEW_BYTES
    preview_bytes = content[:MAX_PREVIEW_BYTES]
    media_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"

    text: str | None = None
    kind = "binary"
    if b"\x00" not in preview_bytes:
        try:
            decoder = codecs.getincrementaldecoder("utf-8")(errors="strict")
            text = decoder.decode(preview_bytes, final=not truncated)
        except UnicodeDecodeError:
            pass
        else:
            kind = "text"

    # `target` is fully resolved, so its own is_symlink() is always False; the
    # unresolved path is what tells us whether saving would be refused.
    is_symlink = resolved_root.joinpath(*parts).is_symlink()
    return {
        "root": str(display_root),
        **_path_payload(display_root, parts),
        "name": target.name,
        "kind": kind,
        "mediaType": media_type,
        "size": target_stat.st_size,
        "modified": target_stat.st_mtime,
        "truncated": truncated,
        "previewBytes": len(preview_bytes),
        "content": text,
        "editable": kind == "text" and not truncated and not is_symlink,
    }


@dataclass
class _ArchiveProgress:
    inspected_count: int = 0
    file_count: int = 0
    directory_count: int = 0
    skipped_count: int = 0
    uncompressed_size: int = 0


def _archive_component(name: str) -> str:
    """Keep ordinary names readable while escaping ZIP-hostile characters."""
    result: list[str] = []
    for character in name:
        codepoint = ord(character)
        if character == "%":
            result.append("%25")
        elif character == "\\":
            result.append("%5C")
        elif codepoint < 32 or codepoint == 127 or 0xD800 <= codepoint <= 0xDFFF:
            result.append(f"%{codepoint:04X}")
        else:
            result.append(character)
    return "".join(result) or "unnamed"


def _archive_source_name(value: str) -> str:
    """Validate one existing directory entry without narrowing Unix names."""
    if not isinstance(value, str):
        raise TypeError("selected name must be a string")
    if not value:
        raise ValueError("selected name is required")
    if value in {".", ".."} or "/" in value:
        raise ValueError("selected name must name one item in this folder")
    if "\x00" in value:
        raise ValueError("selected name cannot contain a null byte")
    if len(value.encode("utf-8")) > MAX_FILE_NAME_BYTES:
        raise ValueError(
            f"selected name must be {MAX_FILE_NAME_BYTES} UTF-8 bytes or fewer"
        )
    return value


def _archive_source_path(value: str) -> tuple[str, ...]:
    """Validate a relative descendant path selected from the current folder."""
    parts = _relative_parts(value)
    if not parts:
        raise ValueError("selected path must name an item in this folder")
    return parts


def _archive_timestamp(modified: float) -> tuple[int, int, int, int, int, int]:
    try:
        timestamp = time.localtime(modified)
    except (OSError, OverflowError, ValueError):
        return (1980, 1, 1, 0, 0, 0)
    if timestamp.tm_year < 1980:
        return (1980, 1, 1, 0, 0, 0)
    if timestamp.tm_year > 2107:
        return (2107, 12, 31, 23, 59, 58)
    return (
        timestamp.tm_year,
        timestamp.tm_mon,
        timestamp.tm_mday,
        timestamp.tm_hour,
        timestamp.tm_min,
        timestamp.tm_sec,
    )


def _archive_info(
    archive_path: str,
    entry_stat: os.stat_result,
    *,
    directory: bool,
) -> zipfile.ZipInfo:
    name = f"{archive_path.rstrip('/')}/" if directory else archive_path
    info = zipfile.ZipInfo(name, _archive_timestamp(entry_stat.st_mtime))
    info.create_system = 3
    info.compress_type = zipfile.ZIP_DEFLATED
    file_type = stat.S_IFDIR if directory else stat.S_IFREG
    info.external_attr = (file_type | _preserved_mode(entry_stat)) << 16
    if directory:
        info.external_attr |= 0x10
    return info


def _add_archive_entry(
    archive: zipfile.ZipFile,
    parent_descriptor: int,
    source_name: str,
    archive_parts: tuple[str, ...],
    progress: _ArchiveProgress,
) -> None:
    progress.inspected_count += 1
    if progress.inspected_count > MAX_FILE_ARCHIVE_ENTRIES:
        raise FileBrowserArchiveLimitError(
            f"selection expands past the {MAX_FILE_ARCHIVE_ENTRIES:,}-entry archive limit"
        )

    entry_stat = os.stat(
        source_name,
        dir_fd=parent_descriptor,
        follow_symlinks=False,
    )
    if stat.S_ISLNK(entry_stat.st_mode):
        progress.skipped_count += 1
        return

    archive_path = "/".join(archive_parts)
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    close_on_exec = getattr(os, "O_CLOEXEC", 0)
    if stat.S_ISDIR(entry_stat.st_mode):
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | close_on_exec | no_follow
        try:
            directory_descriptor = os.open(
                source_name,
                flags,
                dir_fd=parent_descriptor,
            )
        except OSError as error:
            if error.errno == errno.ELOOP:
                progress.skipped_count += 1
                return
            raise
        try:
            opened_stat = os.fstat(directory_descriptor)
            if not stat.S_ISDIR(opened_stat.st_mode):
                progress.skipped_count += 1
                return
            archive.writestr(
                _archive_info(archive_path, opened_stat, directory=True),
                b"",
            )
            progress.directory_count += 1
            with os.scandir(directory_descriptor) as scanner:
                for child in scanner:
                    _add_archive_entry(
                        archive,
                        directory_descriptor,
                        child.name,
                        (*archive_parts, _archive_component(child.name)),
                        progress,
                    )
        finally:
            os.close(directory_descriptor)
        return

    if not stat.S_ISREG(entry_stat.st_mode):
        progress.skipped_count += 1
        return

    flags = os.O_RDONLY | close_on_exec | no_follow
    try:
        file_descriptor = os.open(source_name, flags, dir_fd=parent_descriptor)
    except OSError as error:
        if error.errno == errno.ELOOP:
            progress.skipped_count += 1
            return
        raise
    try:
        opened_stat = os.fstat(file_descriptor)
        if not stat.S_ISREG(opened_stat.st_mode):
            progress.skipped_count += 1
            return
        if progress.uncompressed_size + opened_stat.st_size > MAX_FILE_ARCHIVE_BYTES:
            raise FileBrowserArchiveLimitError(
                "selection exceeds the 256 MiB uncompressed archive limit"
            )
        with os.fdopen(file_descriptor, "rb") as source:
            file_descriptor = -1
            with archive.open(
                _archive_info(archive_path, opened_stat, directory=False),
                mode="w",
                force_zip64=True,
            ) as destination:
                while chunk := source.read(FILE_ARCHIVE_COPY_CHUNK_BYTES):
                    progress.uncompressed_size += len(chunk)
                    if progress.uncompressed_size > MAX_FILE_ARCHIVE_BYTES:
                        raise FileBrowserArchiveLimitError(
                            "selection exceeds the 256 MiB uncompressed archive limit"
                        )
                    destination.write(chunk)
        progress.file_count += 1
    finally:
        if file_descriptor >= 0:
            os.close(file_descriptor)


def _add_archive_path_entry(
    archive: zipfile.ZipFile,
    parent_descriptor: int,
    source_parts: tuple[str, ...],
    archive_parts: tuple[str, ...],
    progress: _ArchiveProgress,
) -> None:
    """Add a descendant selected by a safe path, without following links."""
    if len(source_parts) == 1:
        _add_archive_entry(
            archive,
            parent_descriptor,
            source_parts[0],
            (*archive_parts, _archive_component(source_parts[0])),
            progress,
        )
        return

    source_name = source_parts[0]
    entry_stat = os.stat(
        source_name,
        dir_fd=parent_descriptor,
        follow_symlinks=False,
    )
    if stat.S_ISLNK(entry_stat.st_mode):
        progress.skipped_count += 1
        return
    if not stat.S_ISDIR(entry_stat.st_mode):
        raise NotADirectoryError("selected path has a non-directory parent")

    flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
    )
    try:
        directory_descriptor = os.open(
            source_name,
            flags,
            dir_fd=parent_descriptor,
        )
    except OSError as error:
        if error.errno == errno.ELOOP:
            progress.skipped_count += 1
            return
        raise
    try:
        _add_archive_path_entry(
            archive,
            directory_descriptor,
            source_parts[1:],
            (*archive_parts, _archive_component(source_name)),
            progress,
        )
    finally:
        os.close(directory_descriptor)


def create_download_archive(
    root_path: str,
    directory_path: str,
    names: list[str] | None = None,
    *,
    paths: list[str] | None = None,
    boundary: Path | None,
) -> FileBrowserArchive:
    """Create a bounded temporary ZIP from entries in one displayed folder."""
    if (names is None) == (paths is None):
        raise TypeError("provide names or paths, but not both")
    selected: list[tuple[str, tuple[str, ...]]]
    if names is not None:
        if not isinstance(names, list):
            raise TypeError("names must be an array")
        selected = [(_archive_source_name(name), (name,)) for name in names]
    else:
        if not isinstance(paths, list):
            raise TypeError("paths must be an array")
        selected = [
            (path, _archive_source_path(path))
            for path in paths
        ]
    if not selected:
        raise ValueError("select at least one file or folder")
    if len(selected) > MAX_FILE_ARCHIVE_SELECTION:
        raise FileBrowserArchiveLimitError(
            f"select no more than {MAX_FILE_ARCHIVE_SELECTION:,} items at once"
        )
    selected_keys = [
        "/".join(parts)
        for _display_name, parts in selected
    ]
    if len(set(selected_keys)) != len(selected_keys):
        raise ValueError("selected paths must be unique")
    if paths is not None:
        # A directory selection already contains every descendant. Dropping
        # those descendants prevents duplicate ZIP members when a nested
        # search result and its parent are both checked.
        selected_keys_set = set(selected_keys)
        selected = [
            item
            for item in selected
            if not any(
                "/".join(item[1][:index]) in selected_keys_set
                for index in range(1, len(item[1]))
            )
        ]

    _display_root, _resolved_root, directory, _parts = _resolve_target(
        root_path,
        directory_path,
        boundary,
    )
    if not stat.S_ISDIR(directory.stat().st_mode):
        raise NotADirectoryError("path is not a directory")

    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    directory_descriptor = os.open(directory, flags)
    archive_descriptor = -1
    archive_path: Path | None = None
    progress = _ArchiveProgress()
    try:
        archive_descriptor, archive_name = tempfile.mkstemp(
            prefix="muxdeck-files-",
            suffix=".zip",
        )
        archive_path = Path(archive_name)
        with os.fdopen(archive_descriptor, "w+b") as archive_file:
            archive_descriptor = -1
            with zipfile.ZipFile(
                archive_file,
                mode="w",
                compression=zipfile.ZIP_DEFLATED,
                allowZip64=True,
            ) as archive:
                for _display_name, parts in selected:
                    _add_archive_path_entry(
                        archive,
                        directory_descriptor,
                        parts,
                        (),
                        progress,
                    )
        if progress.file_count == 0 and progress.directory_count == 0:
            raise FileBrowserUnsupportedFileError(
                "selected items contain only links or special files"
            )
        result_stat = archive_path.stat()
        folder_name = _archive_component(directory.name or "root")
        return FileBrowserArchive(
            path=archive_path,
            name=f"{folder_name}-selection.zip",
            size=result_stat.st_size,
            file_count=progress.file_count,
            directory_count=progress.directory_count,
            skipped_count=progress.skipped_count,
            uncompressed_size=progress.uncompressed_size,
        )
    except BaseException:
        if archive_path is not None:
            archive_path.unlink(missing_ok=True)
        raise
    finally:
        if archive_descriptor >= 0:
            os.close(archive_descriptor)
        os.close(directory_descriptor)


def resolve_file_download(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> FileBrowserDownload:
    _display_root, _resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")
    return FileBrowserDownload(path=target, name=parts[-1])


def resolve_file_image_preview(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> FileBrowserImagePreview:
    _display_root, _resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")

    media_type = _raster_image_media_type(target)
    if media_type is None:
        raise FileBrowserUnsupportedImageError(
            "path is not a supported raster image"
        )
    if target_stat.st_size > MAX_IMAGE_PREVIEW_BYTES:
        raise FileBrowserImageTooLargeError(
            "image exceeds the 25 MiB inline preview limit"
        )
    return FileBrowserImagePreview(
        path=target,
        name=parts[-1],
        media_type=media_type,
    )


def resolve_file_pdf_preview(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> FileBrowserPdfPreview:
    _display_root, _resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")
    if not _is_pdf(target):
        raise FileBrowserUnsupportedPdfError("path is not a signature-verified PDF")
    if target_stat.st_size > MAX_PDF_PREVIEW_BYTES:
        raise FileBrowserPdfTooLargeError(
            "PDF exceeds the 50 MiB inline preview limit"
        )
    return FileBrowserPdfPreview(path=target, name=parts[-1])


def resolve_file_svg_preview(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> FileBrowserSvgPreview:
    """Resolve an SVG that may be rendered by the browser.

    Like the HTML endpoint, the extension check is deliberate: this response
    declares ``image/svg+xml``, which a browser executes as a document, so it
    must never become a content-type override for arbitrary files.
    """
    _display_root, _resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")
    # Check the requested name, not the resolved target: a contained symlink
    # may point at a file with another suffix.
    if Path(parts[-1]).suffix.casefold() != ".svg":
        raise FileBrowserUnsupportedSvgError("path is not an SVG image")
    if target_stat.st_size > MAX_SVG_PREVIEW_BYTES:
        raise FileBrowserSvgTooLargeError(
            "SVG exceeds the 5 MiB inline preview limit"
        )
    return FileBrowserSvgPreview(path=target, name=parts[-1])


def resolve_file_html_preview(
    root_path: str,
    relative_path: str,
    *,
    boundary: Path | None,
) -> FileBrowserHtmlPreview:
    """Resolve an HTML document that may be opened in an isolated tab.

    The extension check is deliberate: this endpoint returns a browser-
    interpreted ``text/html`` response and must never be usable as a generic
    content-type override for arbitrary files.
    """
    _display_root, _resolved_root, target, parts = _resolve_target(
        root_path,
        relative_path,
        boundary,
    )
    target_stat = target.stat()
    if stat.S_ISDIR(target_stat.st_mode):
        raise IsADirectoryError("path is a directory")
    if not stat.S_ISREG(target_stat.st_mode):
        raise FileBrowserUnsupportedFileError("path is not a regular file")
    # Check the name supplied inside the browsed root, not the resolved target
    # suffix: a safely-contained symlink may point at a file with another name,
    # but the response is still only eligible when the requested entry is HTML.
    if Path(parts[-1]).suffix.casefold() not in {".html", ".htm"}:
        raise FileBrowserUnsupportedHtmlError(
            "path is not an HTML document"
        )
    if target_stat.st_size > MAX_HTML_PREVIEW_BYTES:
        raise FileBrowserHtmlTooLargeError(
            f"HTML document exceeds the {MAX_HTML_PREVIEW_BYTES // (1024 * 1024)} MiB preview limit"
        )
    return FileBrowserHtmlPreview(path=target, name=parts[-1])


def upload_file(
    root_path: str,
    relative_directory: str,
    filename: str,
    content: bytes,
    *,
    boundary: Path | None,
) -> dict[str, object]:
    if not isinstance(content, bytes):
        raise TypeError("file content must be bytes")
    if len(content) > MAX_FILE_UPLOAD_BYTES:
        raise ValueError(
            f"file must be {MAX_FILE_UPLOAD_BYTES // (1024 * 1024)} MiB or smaller"
        )
    filename = _entry_name(filename)
    display_root, _resolved_root, target, directory_parts = _resolve_target(
        root_path,
        relative_directory,
        boundary,
    )
    if not stat.S_ISDIR(target.stat().st_mode):
        raise NotADirectoryError("upload destination is not a directory")

    file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    file_flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    directory_descriptor = _open_directory(target)
    try:
        try:
            descriptor = os.open(
                filename,
                file_flags,
                NEW_FILE_MODE,
                dir_fd=directory_descriptor,
            )
        except FileExistsError as error:
            raise FileBrowserDestinationExistsError(
                "a file or directory with this name already exists"
            ) from error

        try:
            with os.fdopen(descriptor, "wb") as output:
                output.write(content)
                output.flush()
                os.fchmod(output.fileno(), NEW_FILE_MODE)
                os.fsync(output.fileno())
                uploaded_stat = os.fstat(output.fileno())
        except BaseException:
            try:
                os.unlink(filename, dir_fd=directory_descriptor)
            except FileNotFoundError:
                pass
            raise
    finally:
        os.close(directory_descriptor)

    return _stat_entry_payload(
        display_root,
        (*directory_parts, filename),
        uploaded_stat,
    )


def create_entry(
    root_path: str,
    relative_directory: str,
    name: str,
    kind: str = "directory",
    *,
    boundary: Path | None,
) -> dict[str, object]:
    """Create an empty directory or regular file inside the pane working tree."""
    if kind not in ENTRY_KINDS:
        raise ValueError("kind must be directory or file")
    name = _entry_name(name, "name")
    display_root, _resolved_root, target, directory_parts = _resolve_target(
        root_path,
        relative_directory,
        boundary,
    )
    if not stat.S_ISDIR(target.stat().st_mode):
        raise NotADirectoryError("destination is not a directory")

    directory_descriptor = _open_directory(target)
    try:
        if kind == "directory":
            try:
                os.mkdir(name, NEW_DIRECTORY_MODE, dir_fd=directory_descriptor)
            except FileExistsError as error:
                raise FileBrowserDestinationExistsError(
                    "a file or directory with this name already exists"
                ) from error
            try:
                os.chmod(
                    name,
                    NEW_DIRECTORY_MODE,
                    dir_fd=directory_descriptor,
                    follow_symlinks=False,
                )
                created_stat = os.stat(
                    name,
                    dir_fd=directory_descriptor,
                    follow_symlinks=False,
                )
            except BaseException:
                try:
                    os.rmdir(name, dir_fd=directory_descriptor)
                except OSError:
                    pass
                raise
        else:
            file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            file_flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
            try:
                descriptor = os.open(
                    name,
                    file_flags,
                    NEW_FILE_MODE,
                    dir_fd=directory_descriptor,
                )
            except FileExistsError as error:
                raise FileBrowserDestinationExistsError(
                    "a file or directory with this name already exists"
                ) from error
            try:
                os.fchmod(descriptor, NEW_FILE_MODE)
                created_stat = os.fstat(descriptor)
            except BaseException:
                try:
                    os.unlink(name, dir_fd=directory_descriptor)
                except OSError:
                    pass
                raise
            finally:
                os.close(descriptor)
    finally:
        os.close(directory_descriptor)

    return _stat_entry_payload(
        display_root,
        (*directory_parts, name),
        created_stat,
    )


def _resolve_move_destination(
    root_path: str,
    destination_path: str,
    boundary: Path | None,
) -> tuple[Path, Path, tuple[str, ...]]:
    parts = _relative_parts(destination_path)
    if not parts:
        raise ValueError("destination must name an entry inside the pane working directory")
    _entry_name(parts[-1], "destination name")
    _display_root, resolved_root, resolved_parent, _parts = _resolve_parent(
        root_path,
        destination_path,
        boundary,
    )
    return resolved_root, resolved_parent, parts


def move_entry(
    root_path: str,
    relative_path: str,
    destination_path: str,
    *,
    boundary: Path | None,
) -> dict[str, object]:
    """Rename or move one entry to another location inside the same root."""
    display_root, resolved_root, source_parent, source_parts = _resolve_parent(
        root_path,
        relative_path,
        boundary,
    )
    _dest_root, destination_parent, destination_parts = _resolve_move_destination(
        root_path,
        destination_path,
        boundary,
    )
    source_name = source_parts[-1]
    destination_name = destination_parts[-1]

    source_path = source_parent / source_name
    source_stat = os.lstat(source_path)
    destination_target = destination_parent / destination_name
    if source_path == destination_target:
        raise ValueError("destination matches the current path")
    if stat.S_ISDIR(source_stat.st_mode) and _is_within(
        source_path,
        destination_parent,
    ):
        raise ValueError("a folder cannot be moved inside itself")
    if not _is_within(resolved_root, destination_target):
        raise FileBrowserPathOutsideRootError(
            "destination resolves outside the pane working directory"
        )

    source_descriptor = _open_directory(source_parent)
    try:
        destination_descriptor = (
            source_descriptor
            if destination_parent == source_parent
            else _open_directory(destination_parent)
        )
        try:
            # POSIX rename replaces an existing destination, so the name is
            # checked first. The remaining window is small and only spans the
            # caller's own working tree.
            try:
                os.lstat(destination_name, dir_fd=destination_descriptor)
            except FileNotFoundError:
                pass
            else:
                raise FileBrowserDestinationExistsError(
                    "a file or directory with this name already exists"
                )
            try:
                os.rename(
                    source_name,
                    destination_name,
                    src_dir_fd=source_descriptor,
                    dst_dir_fd=destination_descriptor,
                )
            except OSError as error:
                if error.errno == errno.EXDEV:
                    raise ValueError(
                        "cannot move across filesystems from the browser"
                    ) from error
                raise
            moved_stat = os.lstat(
                destination_name,
                dir_fd=destination_descriptor,
            )
        finally:
            if destination_descriptor != source_descriptor:
                os.close(destination_descriptor)
    finally:
        os.close(source_descriptor)

    if not stat.S_ISLNK(moved_stat.st_mode):
        return _stat_entry_payload(display_root, destination_parts, moved_stat)

    # A moved symlink is described the way the listing describes it: only a
    # target that resolves back inside the root may be stat()ed, so a rename can
    # never report the size, type, or mtime of a file outside the pane tree.
    target_stat: os.stat_result | None = None
    try:
        resolved_target = destination_target.resolve(strict=True)
        if _is_within(resolved_root, resolved_target):
            target_stat = resolved_target.stat()
    except (OSError, RuntimeError):
        target_stat = None
    if target_stat is None:
        return _entry_payload(
            display_root,
            destination_parts,
            kind="other",
            size=None,
            modified=None,
            symlink=True,
            accessible=False,
        )
    return _stat_entry_payload(
        display_root,
        destination_parts,
        target_stat,
        symlink=True,
    )


def copy_entry(
    root_path: str,
    relative_path: str,
    destination_path: str,
    *,
    boundary: Path | None,
) -> dict[str, object]:
    """Duplicate one regular file to another name inside the same root."""
    display_root, resolved_root, source_parent, source_parts = _resolve_parent(
        root_path,
        relative_path,
        boundary,
    )
    _dest_root, destination_parent, destination_parts = _resolve_move_destination(
        root_path,
        destination_path,
        boundary,
    )
    source_path = source_parent / source_parts[-1]
    destination_target = destination_parent / destination_parts[-1]
    if not _is_within(resolved_root, destination_target):
        raise FileBrowserPathOutsideRootError(
            "destination resolves outside the pane working directory"
        )
    if source_path == destination_target:
        raise ValueError("destination matches the current path")

    file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    file_flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    source_parent_descriptor = _open_directory(source_parent)
    try:
        # Inspected through the descriptor the read below also uses.
        source_stat = os.lstat(source_parts[-1], dir_fd=source_parent_descriptor)
        if stat.S_ISDIR(source_stat.st_mode):
            raise IsADirectoryError("folders cannot be duplicated from the browser")
        if not stat.S_ISREG(source_stat.st_mode):
            raise FileBrowserUnsupportedFileError(
                "only regular files can be duplicated"
            )
        if source_stat.st_size > MAX_COPY_BYTES:
            raise FileBrowserContentTooLargeError(
                f"file must be {MAX_COPY_BYTES // (1024 * 1024)} MiB or smaller to duplicate"
            )

        mode = _preserved_mode(source_stat)
        destination_descriptor = _open_directory(destination_parent)
        try:
            try:
                descriptor = os.open(
                    destination_parts[-1],
                    file_flags,
                    mode,
                    dir_fd=destination_descriptor,
                )
            except FileExistsError as error:
                raise FileBrowserDestinationExistsError(
                    "a file or directory with this name already exists"
                ) from error
            try:
                # Opened relative to the validated parent and without following
                # links, so a symlink swapped in after the lstat above cannot
                # redirect the read outside the root.
                source_flags = os.O_RDONLY
                source_flags |= getattr(os, "O_CLOEXEC", 0)
                source_flags |= getattr(os, "O_NOFOLLOW", 0)
                try:
                    source_descriptor = os.open(
                        source_parts[-1],
                        source_flags,
                        dir_fd=source_parent_descriptor,
                    )
                except OSError as error:
                    # O_NOFOLLOW reports ELOOP when the name became a symlink
                    # after the stat above. Answering "too long or cannot be
                    # resolved" would describe the wrong problem entirely.
                    if error.errno != errno.ELOOP:
                        raise
                    raise FileBrowserUnsupportedFileError(
                        "only regular files can be duplicated"
                    ) from error
                with os.fdopen(source_descriptor, "rb") as source, os.fdopen(
                    descriptor,
                    "wb",
                ) as output:
                    shutil.copyfileobj(source, output, 256 * 1024)
                    output.flush()
                    os.fchmod(output.fileno(), mode)
                    os.fsync(output.fileno())
                    copied_stat = os.fstat(output.fileno())
            except BaseException:
                try:
                    os.unlink(destination_parts[-1], dir_fd=destination_descriptor)
                except OSError:
                    pass
                raise
        finally:
            os.close(destination_descriptor)
    finally:
        os.close(source_parent_descriptor)

    return _stat_entry_payload(display_root, destination_parts, copied_stat)


def delete_entry(
    root_path: str,
    relative_path: str,
    *,
    recursive: bool = False,
    boundary: Path | None,
) -> dict[str, object]:
    """Remove one file, symlink, or directory inside the browsed tree."""
    display_root, _resolved_root, parent, parts = _resolve_parent(
        root_path,
        relative_path,
        boundary,
    )
    name = parts[-1]
    target = parent / name
    removed_entries = 0

    directory_descriptor = _open_directory(parent)
    try:
        # Taken through the descriptor so the entry inspected here is the one
        # the removal below acts on, even if a parent were swapped in between.
        entry_stat = os.lstat(name, dir_fd=directory_descriptor)
        is_directory = stat.S_ISDIR(entry_stat.st_mode)
        if not is_directory:
            os.unlink(name, dir_fd=directory_descriptor)
        elif _directory_is_empty(target):
            os.rmdir(name, dir_fd=directory_descriptor)
        elif not recursive:
            counted = _count_tree_entries(target, MAX_RECURSIVE_DELETE_ENTRIES)
            raise FileBrowserDirectoryNotEmptyError(
                f"folder is not empty and holds {counted.describe()}"
            )
        else:
            counted = _count_tree_entries(target, MAX_RECURSIVE_DELETE_ENTRIES)
            if counted.capped:
                raise ValueError(
                    "folder holds too many entries to delete from the browser; "
                    f"the limit is {MAX_RECURSIVE_DELETE_ENTRIES:,}"
                )
            _remove_tree(name, target, directory_descriptor, counted.total)
            removed_entries = counted.total
    finally:
        os.close(directory_descriptor)

    return {
        **_path_payload(display_root, parts),
        "name": name,
        "kind": _stat_kind(entry_stat.st_mode),
        "symlink": stat.S_ISLNK(entry_stat.st_mode),
        "removedEntries": removed_entries,
    }


def write_text_file(
    root_path: str,
    relative_path: str,
    content: str,
    *,
    expected_modified: float | None = None,
    boundary: Path | None,
) -> dict[str, object]:
    """Replace the contents of one existing regular file atomically."""
    if not isinstance(content, str):
        raise TypeError("content must be a string")
    encoded = content.encode("utf-8")
    if len(encoded) > MAX_TEXT_WRITE_BYTES:
        raise FileBrowserContentTooLargeError(
            f"file must be {MAX_TEXT_WRITE_BYTES // (1024 * 1024)} MiB or smaller to save"
        )

    display_root, _resolved_root, parent, parts = _resolve_parent(
        root_path,
        relative_path,
        boundary,
    )
    name = parts[-1]
    file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    file_flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    directory_descriptor = _open_directory(parent)
    try:
        # Inspected through the descriptor the rename below also uses, so the
        # file these checks accept is the file that gets replaced.
        target_stat = os.lstat(name, dir_fd=directory_descriptor)
        if stat.S_ISDIR(target_stat.st_mode):
            raise IsADirectoryError("path is a directory")
        if stat.S_ISLNK(target_stat.st_mode):
            raise FileBrowserUnsupportedFileError(
                "symlinked files cannot be edited from the browser"
            )
        if not stat.S_ISREG(target_stat.st_mode):
            raise FileBrowserUnsupportedFileError("path is not a regular file")
        if (
            expected_modified is not None
            and round(target_stat.st_mtime, 3) != round(expected_modified, 3)
        ):
            raise FileBrowserConflictError(
                "the file changed on disk since it was opened; reload before saving"
            )

        mode = _preserved_mode(target_stat)
        temporary_name: str | None = None
        for attempt in range(10):
            candidate = f".{name}.muxdeck-{os.getpid()}-{attempt}.tmp"
            if len(candidate.encode("utf-8")) > MAX_FILE_NAME_BYTES:
                candidate = f".muxdeck-{os.getpid()}-{attempt}.tmp"
            try:
                descriptor = os.open(
                    candidate,
                    file_flags,
                    mode,
                    dir_fd=directory_descriptor,
                )
            except FileExistsError:
                continue
            temporary_name = candidate
            break
        if temporary_name is None:
            raise OSError("unable to allocate a temporary file for the save")

        try:
            with os.fdopen(descriptor, "wb") as output:
                output.write(encoded)
                output.flush()
                os.fchmod(output.fileno(), mode)
                os.fsync(output.fileno())
            os.rename(
                temporary_name,
                name,
                src_dir_fd=directory_descriptor,
                dst_dir_fd=directory_descriptor,
            )
        except BaseException:
            try:
                os.unlink(temporary_name, dir_fd=directory_descriptor)
            except OSError:
                pass
            raise
        os.fsync(directory_descriptor)
        saved_stat = os.stat(name, dir_fd=directory_descriptor, follow_symlinks=False)
    finally:
        os.close(directory_descriptor)

    payload = _stat_entry_payload(display_root, parts, saved_stat)
    payload["root"] = str(display_root)
    return payload
