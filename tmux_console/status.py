from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass
from itertools import pairwise
from typing import Literal

from .tmux import Pane, Session, TmuxClient, TmuxError

AgentStateName = Literal[
    "working", "running_command", "waiting_human", "waiting_command", "unknown", "other"
]
AgentType = Literal[
    "claude", "codex", "copilot", "cursor", "grok", "dsh-tui", "pi", "omp", "opencode", "agy"
]
DIRECT_AGENT_TYPES: dict[str, AgentType] = {
    "claude": "claude", "codex": "codex", "grok": "grok",
    "pi": "pi", "omp": "omp", "agy": "agy",
}
# The current OpenCode binary is named opencode. The legacy binary's versioned
# name can also appear truncated by Linux's process name field.
OPENCODE_COMMAND_PATTERN = re.compile(r"opencode(?:\.v\d+\.\d+\.\d+)?")
COMMAND_WAIT_PATTERN = re.compile(
    r"^\s*(?:[•●✻✽✶✳✢\u2801-\u28ff]\s+)?waiting for "
    r"(?P<kind>background terminals?|agents?)"
    r"(?:\s+\([^\n]*\))?\s*$",
    re.IGNORECASE,
)
# Claude prints settled/active transcript headlines with these symbols. Looking
# only at the latest headline avoids treating an older wait banner as current.
CLAUDE_HEADLINE_SYMBOLS = "\u273b\u273d\u2736\u2733\u2722"
CLAUDE_ACTIVITY_HEADLINE_PATTERN = re.compile(
    rf"^[\u25cf{CLAUDE_HEADLINE_SYMBOLS}](?:\s|$)"
)
CLAUDE_BACKGROUND_WAIT_PATTERN = re.compile(
    rf"^[{CLAUDE_HEADLINE_SYMBOLS}]\s+waiting for\s+"
    r"[1-9]\d*\s+(?:background agents?|dynamic workflows?)"
    r"(?:\s+and\s+[1-9]\d*\s+(?:background agents?|dynamic workflows?))?"
    r"\s+to finish$",
    re.IGNORECASE,
)
CLAUDE_LEGACY_WAIT_PATTERN = re.compile(
    rf"^[{CLAUDE_HEADLINE_SYMBOLS}]\s+waiting for\s+"
    r"(?P<kind>background terminals?|agents?)(?:\s+\([^\n]*\))?$",
    re.IGNORECASE,
)
CLAUDE_SHELL_FOOTER_PATTERN = re.compile(
    r"(?:^|·)\s*[1-9]\d*\s+shells?"
    r"(?:,\s*[1-9]\d*\s+monitors?)?\s*(?=·|$)",
    re.IGNORECASE,
)
CLAUDE_COMMAND_SUMMARY_PATTERN = re.compile(
    r"^●\s+Running\s+[1-9]\d*\s+shell\s+commands?(?:…|\.\.\.)\s*$",
    re.IGNORECASE,
)
CLAUDE_COMMAND_TOOL_PATTERN = re.compile(r"^●\s+(?:Bash|PowerShell)\(")
CLAUDE_COMMAND_PROGRESS_PATTERN = re.compile(
    r"^\s+⎿\s+Running(?:…|\.\.\.)(?:\s+\([^\n]*\))?\s*$"
)
CLAUDE_COMMAND_BACKGROUND_HINT_PATTERN = re.compile(
    r"^\s+(?:⎿\s+)?\(ctrl\+[a-z](?:\s+ctrl\+[a-z])*"
    r"(?:\s+\(twice\))?\s+to run in background\)\s*$",
    re.IGNORECASE,
)
CLAUDE_HEADLINE_WRAP_LINES = 4
# The Cursor CLI installs as ``cursor-agent`` plus a bare ``agent`` symlink.
CURSOR_COMMANDS = frozenset({"agent", "cursor-agent"})
COPILOT_COMMAND = "copilot"
COPILOT_NODE_COMMAND = "node"
COPILOT_TITLE = "github copilot"
# Copilot keeps a static tmux title throughout a turn. Its bottom status row is
# the reliable distinction: live turns show Working and either esc interrupt or
# ctrl+c interrupt. An idle prompt shows the command/help shortcuts.
COPILOT_WORKING_PATTERN = re.compile(
    r"^\s*(?:[^\w\s]\s+)?working\b.*\b(?:esc|ctrl\+c)\s+interrupt\b", re.IGNORECASE
)
COPILOT_IDLE_PATTERN = re.compile(
    r"/\s+commands\s+\u00b7\s+\?\s+help\s+\u00b7\s+tab\s+next\s+tab\b",
    re.IGNORECASE,
)
COPILOT_DECISION_PATTERN = re.compile(
    r"\benter\s+to\s+select\b.*\besc\s+to\s+cancel\b",
    re.IGNORECASE | re.DOTALL,
)
COPILOT_FOOTER_LINES = 6
DSH_TUI_COMMANDS = frozenset({"dsh-tui", "dst"})
# The npm launcher delegates to dsh and keeps a Node foreground process.
# dsh-TUI 0.16 publishes this branded OSC title for both idle and working turns.
DSH_TUI_RUNTIME_COMMANDS = frozenset({"node", "dsh"})
DSH_TUI_TITLE_PATTERN = re.compile(r"^[⠂⠐✦] 🐋(?: |$)")
# Claude Code 2.1.233 uses the circle-halves spinner in tmux titles. Older
# Claude, Codex, and Grok versions use braille frames instead.
CLAUDE_WORKING_TITLE_FRAMES = frozenset({"\u25d0", "\u25d3", "\u25d1", "\u25d2"})
# Claude also keeps this settled title frame while a long-running turn is still
# active, so its rendered footer must disambiguate the state.
CLAUDE_AMBIGUOUS_TITLE_FRAME = "\u2733"
CLAUDE_ACTIVE_TURN_PATTERN = re.compile(r"\besc to interrupt\b", re.IGNORECASE)
CLAUDE_ACTIVE_STATUS_PATTERN = re.compile(
    r"^\s*[^\w\s]\s+.+(?:\u2026|\.\.\.)\s+"
    r"\([^\n)]*\btokens\b[^\n)]*\)\s*$",
    re.IGNORECASE,
)
CLAUDE_PROMPT_MARKER = "\u276f"
# ``claude attach`` inherits the shell/host title instead of publishing the
# spinner frame.  Its input footer remains stable and identifies an idle
# Claude prompt even when the title contains no Claude-specific glyph.
CLAUDE_INPUT_FOOTER_PATTERN = re.compile(
    r"(?:\bbypass\s+permissions\b|\baccept\s+edits\b|"
    r"\bshift\s*\+\s*tab\s+to\s+cycle\b)",
    re.IGNORECASE,
)
CLAUDE_STATUS_LOOKBACK = 5
CLAUDE_FOOTER_LINES = 12
# The expandable agent switcher is rendered below the input controls, including
# when Claude keeps a settled title during an active turn.
CLAUDE_AGENT_PANEL_HEADER_PATTERN = re.compile(r"^\s*[●○◯]\s+main\s*$")
CLAUDE_AGENT_PANEL_ROW_PATTERN = re.compile(
    r"^\s+(?:[●○◯]\s+\S.*|[↓↑]\s+\d+\s+more)\s*$"
)
# A current worker row includes its elapsed runtime and live token counter.
# Names, agent counts, and completed/quoted rows alone are not activity signals.
CLAUDE_AGENT_PROGRESS_PATTERN = re.compile(
    r"^[●○◯]\s+\S.*?\s+(?:\d+[hms]\s+){1,3}·\s+↓\s+"
    r"\d+(?:\.\d+)?[kKmM]?\s+tokens\s*$"
)
# Cursor's interrupt hint sits in the footer during a live turn, but it is drawn
# as a placeholder, so typing a follow-up mid-turn hides it again.
CURSOR_RUNNING_PATTERN = re.compile(
    r"\b(?:ctrl\+c|esc) to (?:stop|interrupt)\b", re.IGNORECASE
)
# Cursor marks its input line with an arrow and keeps the turn indicators on and
# just above it, under any queued messages.
CURSOR_PROMPT_MARKER = "\u2192"
# A running turn spins two braille frames ahead of the current verb.
CURSOR_SPINNER_PATTERN = re.compile(r"^\s*[\u2800-\u28ff]{2}\s+\S")
CURSOR_STATUS_LOOKBACK = 5
# Tool and mode approvals replace the input placeholder with their own prompt.
CURSOR_DECISION_PATTERN = re.compile(
    r"waiting for decision|approve mode switch", re.IGNORECASE
)
CURSOR_FOOTER_LINES = 12
# Grok can settle its title while a background Run task is still executing.
# Inspect the input controls and the task panel attached immediately above them
# rather than interpreting that title change as a completed turn.
GROK_PROMPT_PATTERN = re.compile(r"^\s*│\s*❯(?:\s|$)")
GROK_INPUT_FOOTER_PATTERN = re.compile(
    r"\bShift\+Tab:mode\b.*\bCtrl\+\.:shortcuts\b", re.IGNORECASE
)
GROK_BROWSE_FOOTER_PATTERN = re.compile(
    r"\s*Space:prompt\s*[│|]\s*Enter:open"
    r"(?:\s*[│|]\s*Ctrl\+e:expand thinking)?"
    r"\s*[│|]\s*Ctrl\+\.:shortcuts\s*",
    re.IGNORECASE,
)
GROK_MODEL_BORDER_PATTERN = re.compile(
    r"^\s*╰─+[^╯]*\bgrok[ -]\d[^╯]*╯\s*$", re.IGNORECASE
)
GROK_VERSION_FOOTER_PATTERN = re.compile(
    r"\s*Grok Build\s+\d+(?:\.\d+){1,2}(?:[-+]\S+)?\s*", re.IGNORECASE
)
GROK_RUNNING_CONTROL_PATTERN = re.compile(
    r"\b(?:Ctrl\+c:cancel|Enter:queue)\b", re.IGNORECASE
)
GROK_LIVE_STATUS_PATTERN = re.compile(
    r"^\s*[\u2801-\u28ff]\s+\S[^\n]*\[stop\]\s*$"
)
GROK_TASK_HEADER_PATTERN = re.compile(r"^\s*[▾▸]\s+Tasks\s+\d+\s*$")
GROK_WORKING_TASK_FRAMES = frozenset("⋅:⸬⁙")
GROK_TASK_ROW_PATTERN = re.compile(
    r"^\s*(?P<frame>[⋅:⸬⁙●✓√])\s+(?P<kind>\S+)\s+\S.*$"
)
PROMPT_RULE_PATTERN = re.compile(r"\s*─{3,}\s*")
PI_RULE_PATTERN = re.compile(r"\s*─{2,}(?:\s+[↑↓]\s+\d+\s+more\s+─+)?\s*")
PI_CONTEXT_PATTERN = re.compile(r"(?:^|\s)(?:\?|\d+(?:\.\d+)?%)/\d+(?:\.\d+)?[kKmMbB]?(?:\s|$)")
PI_ACTIVE_RULE_PATTERN = re.compile(r"\s*─{2,}\s*[⠁-⣿](?:\s+\S.*|─*)\s*")
PI_COMMAND_PATTERN = re.compile(
    r"\s*[⠁-⣿]\s+Running(?:\.\.\.|…)\s+\([^()]+ to cancel\)\s*"
)
PI_DECISION_PATTERN = re.compile(r"\bEnter to select\b.*\bEscape/Ctrl\+C to cancel\b", re.IGNORECASE)
OMP_TITLE_PATTERN = re.compile(r"^π (?P<state>[>!:⠁-⣿○◔◑◕●/|\\-])(?: |$)")
OMP_COMPOSER_PATTERN = re.compile(r"^\s*╰─(?:\s|$)")
OMP_EDITOR_RULE_PATTERN = re.compile(r"\s*─{3,}(?:\s+\S.*\s+─+)?\s*")
OMP_EDITOR_PROMPT_PATTERN = re.compile(r"\s*❯(?:\s|$)")
OMP_COMMAND_PATTERN = re.compile(r"\s*─{2,}\s+\S\s+Running(?:…|\.\.\.)\s+\([^()]+ to cancel\)\s+─+\s*")
OPENCODE_FOOTER_PATTERN = re.compile(
    r"\b(?:shift\+)?tab\s+agents\s+ctrl\+p\s+commands\s*$", re.IGNORECASE
)
OPENCODE_COMMAND_HINT_PATTERN = re.compile(r"\bctrl\+p\s+commands\b", re.IGNORECASE)
OPENCODE_MINI_FOOTER_PATTERN = re.compile(r"\s·\s+ctrl\+p\s+menu\s*$", re.IGNORECASE)
OPENCODE_ACTIVITY_PATTERN = re.compile(r"\besc\s+interrupt\b", re.IGNORECASE)
OPENCODE_ACTIVITY_BAR_PATTERN = re.compile(r"\s*[■⬝]+\s+esc\s+interrupt\b", re.IGNORECASE)
OPENCODE_BUSY_HEADER_PATTERN = re.compile(r"\s*[⠁-⣿]\s+\S.*\s\+\s*")
OPENCODE_PERMISSION_PATTERN = re.compile(
    r"\bAllow once\b.*\bReject\b.*\benter\s+confirm\b", re.IGNORECASE
)
OPENCODE_SELECTOR_PATTERN = re.compile(
    r"\s*(?:Commands|Select model|Search (?:commands|models))\s{2,}esc\s*"
)
OPENCODE_COMPOSER_RULE_PATTERN = re.compile(r"\s*╹▀{3,}\s*")
# A draft can hide the shortcut hint while the model and effort remain visible.
AGY_FOOTER_PATTERN = re.compile(
    r"\s*(?:(?P<active>esc to cancel|Press \S+ to edit queued messages)"
    r"|\? for shortcuts)(?:\s|$)"
    r"|\s{2,}\S.*\s+·\s+(?:low|medium|high|xhigh|max)\s*$",
    re.IGNORECASE,
)
AGY_PROMPT_PATTERN = re.compile(r"\s*>(?:\s|$)")
AGY_TASK_ROW_PATTERN = re.compile(
    r"\s*(?P<icon>[^\w\s])\s+\[\d{2}:\d{2}:\d{2}\]\s+(?P<task>\S.*)"
)
AGY_CHECKLIST_PATTERN = re.compile(r"\s*\d+/\d+ steps\b.*")
AGY_ACTIVITY_PATTERN = re.compile(
    r"\s*(?:[^\w\s]\s+)?(?P<operation>Thinking|Running command)(?:\.\.\.|…)"
    r"\s+\d+(?:\.\d+)?[hms](?:\s+\d+[ms])*\s*",
    re.IGNORECASE,
)
SCREEN_TAIL_LINES = 20
ACTIVITY_STALE_SECONDS = 15


@dataclass(frozen=True)
class AgentState:
    name: AgentStateName
    reason: str


@dataclass(frozen=True)
class CachedState:
    expires_at: float
    state: AgentState


def _rendered_lines(screen: str) -> list[str]:
    # Agent CLIs draw inline, so their footer ends where the output ends. Anchoring
    # to the pane floor instead would miss it whenever the pane is taller than the
    # transcript, which is every session until it has scrolled once.
    lines = screen.splitlines()
    while lines and not lines[-1].strip():
        lines.pop()
    return lines


def _activity_is_stale(pane: Pane, now: float | None) -> bool:
    age = max(0.0, (now if now is not None else time.time()) - pane.activity)
    return age > ACTIVITY_STALE_SECONDS


def _claude_background_work_state(screen: str) -> AgentState | None:
    # capture_visible already excludes scrollback. Scan the whole pane so a
    # dense task panel cannot push the current headline past an arbitrary tail.
    visible_lines = _rendered_lines(screen)
    for index in reversed(range(len(visible_lines))):
        if not CLAUDE_ACTIVITY_HEADLINE_PATTERN.match(visible_lines[index]):
            continue

        parts: list[str] = []
        for line in visible_lines[index : index + CLAUDE_HEADLINE_WRAP_LINES]:
            if not line.strip() or (
                parts and CLAUDE_ACTIVITY_HEADLINE_PATTERN.match(line)
            ):
                break
            parts.append(line.strip())
            headline = " ".join(parts)
            # Stop as soon as a complete headline is recognized. Update notices,
            # separators, and input controls may follow without a blank row;
            # they must not be mistaken for wrapped headline text.
            if CLAUDE_BACKGROUND_WAIT_PATTERN.fullmatch(headline):
                # Numbered agents and workflows are still executing even when
                # the foreground Claude process is waiting for their result.
                return AgentState("working", "Claude has active background work")
            legacy_wait = CLAUDE_LEGACY_WAIT_PATTERN.fullmatch(headline)
            if legacy_wait:
                if legacy_wait.group("kind").casefold().startswith("background terminal"):
                    return AgentState(
                        "running_command", "Claude is waiting for a running terminal command"
                    )
                return AgentState(
                    "waiting_command", "Agent is waiting for background work"
                )
        return None
    return None


def _claude_footer_and_agents(screen: str) -> tuple[list[str], list[str]]:
    lines = _rendered_lines(screen)
    agents: list[str] = []
    prompt = next(
        (
            index
            for index in reversed(range(len(lines)))
            if lines[index].lstrip().startswith(CLAUDE_PROMPT_MARKER)
        ),
        -1,
    )
    if prompt >= 0:
        for index in range(prompt + 1, len(lines)):
            if not CLAUDE_AGENT_PANEL_HEADER_PATTERN.fullmatch(lines[index]):
                continue
            # Only remove a roster attached to this prompt's mode controls.
            # Its rows (and indented wraps) may fill most of the visible pane;
            # they are not input controls even when a task quotes an interrupt hint.
            if not any(
                CLAUDE_INPUT_FOOTER_PATTERN.search(line)
                for line in lines[prompt + 1 : index]
            ):
                continue
            if not all(
                not line.strip()
                or CLAUDE_AGENT_PANEL_ROW_PATTERN.fullmatch(line)
                or line.startswith("  ")
                for line in lines[index + 1 :]
            ):
                continue
            agents = lines[index + 1 :]
            lines = lines[:index]
            while lines and not lines[-1].strip():
                lines.pop()
            break
    return lines[-CLAUDE_FOOTER_LINES:], agents


def _claude_footer(screen: str) -> list[str]:
    return _claude_footer_and_agents(screen)[0]


def _claude_has_running_agents(screen: str) -> bool:
    _, agents = _claude_footer_and_agents(screen)
    row = ""
    for line in agents:
        if CLAUDE_AGENT_PANEL_ROW_PATTERN.fullmatch(line):
            row = line.strip()
        elif line.startswith("  ") and row:
            row += " " + line.strip()
        else:
            row = ""
        if CLAUDE_AGENT_PROGRESS_PATTERN.fullmatch(row):
            return True
    return False


def _claude_turn_is_live(screen: str) -> bool:
    footer = _claude_footer(screen)
    # capture_visible joins wrapped terminal rows. Exclude the expandable agent
    # roster so the last rendered input control remains the footer's final line.
    if footer and CLAUDE_ACTIVE_TURN_PATTERN.search(footer[-1]):
        return True

    # Typing a follow-up while Claude is still running replaces the interrupt
    # hint. The animated status row remains immediately above the current input
    # prompt and includes Claude's token counter, which keeps this check from
    # mistaking old transcript prose for live activity.
    prompt = next(
        (
            index
            for index in reversed(range(len(footer)))
            if footer[index].lstrip().startswith(CLAUDE_PROMPT_MARKER)
        ),
        -1,
    )
    if prompt < 0:
        return False
    status_rows = footer[max(0, prompt - CLAUDE_STATUS_LOOKBACK) : prompt]
    return any(CLAUDE_ACTIVE_STATUS_PATTERN.fullmatch(line) for line in status_rows)


def _claude_prompt_is_ready(screen: str) -> bool:
    """Return whether the visible Claude footer is at an input prompt.

    A plain hostname title is common for ``claude attach``.  Requiring both the
    prompt marker and Claude's mode footer keeps arbitrary terminal output from
    being mistaken for an idle agent.
    """
    footer = _claude_footer(screen)
    prompt = next(
        (
            index
            for index in reversed(range(len(footer)))
            if footer[index].lstrip().startswith(CLAUDE_PROMPT_MARKER)
        ),
        -1,
    )
    if prompt < 0:
        return False
    return any(
        CLAUDE_INPUT_FOOTER_PATTERN.search(line)
        for line in footer[prompt + 1 :]
    )


def _claude_has_background_shell(screen: str) -> bool:
    # Claude's current input footer counts only pending/running background
    # shells. A completed tool's "Running in the background" transcript text
    # can remain visible long after exit and must not be used as this signal.
    footer = _claude_footer(screen)
    prompt = next(
        (index for index in reversed(range(len(footer)))
         if footer[index].lstrip().startswith(CLAUDE_PROMPT_MARKER)),
        -1,
    )
    if prompt < 0:
        return False
    mode = next(
        (index for index in reversed(range(prompt + 1, len(footer)))
         if CLAUDE_INPUT_FOOTER_PATTERN.search(footer[index])),
        -1,
    )
    if mode < 0:
        return False
    # Restrict matching to complete footer segments after the mode controls,
    # excluding the typed prompt, transcript, and expandable agent roster.
    controls = " ".join(line.strip() for line in footer[mode:])
    return bool(CLAUDE_SHELL_FOOTER_PATTERN.search(controls))


def _claude_has_foreground_command(screen: str) -> bool:
    # The current turn must also be live: historical Running tool summaries can
    # remain on screen at an idle prompt. Search only the newest tool/transcript
    # block before that prompt, crossing neither another response nor a turn.
    lines = _rendered_lines(screen)
    prompt = next(
        (index for index in reversed(range(len(lines)))
         if lines[index].lstrip().startswith(CLAUDE_PROMPT_MARKER)),
        -1,
    )
    if prompt < 0:
        return False
    for index in reversed(range(prompt)):
        line = lines[index]
        if line.lstrip().startswith(CLAUDE_PROMPT_MARKER):
            return False
        if CLAUDE_ACTIVE_STATUS_PATTERN.fullmatch(line):
            continue
        if not CLAUDE_ACTIVITY_HEADLINE_PATTERN.match(line):
            continue
        if CLAUDE_COMMAND_SUMMARY_PATTERN.fullmatch(line):
            return True
        if not CLAUDE_COMMAND_TOOL_PATTERN.match(line):
            return False
        return any(
            CLAUDE_COMMAND_PROGRESS_PATTERN.fullmatch(row)
            or CLAUDE_COMMAND_BACKGROUND_HINT_PATTERN.fullmatch(row)
            for row in lines[index + 1 : prompt]
        )
    return False


def _command_wait_state(screen: str) -> AgentState | None:
    for line in reversed(_rendered_lines(screen)[-SCREEN_TAIL_LINES:]):
        match = COMMAND_WAIT_PATTERN.fullmatch(line)
        if match:
            if match.group("kind").casefold().startswith("background terminal"):
                return AgentState(
                    "running_command", "Agent is waiting for a running terminal command"
                )
            return AgentState("waiting_command", "Agent is waiting for background work")
    return None


def _title_has_live_activity(command: str, title: str) -> bool:
    first = title.strip()[:1]
    return bool(
        first
        and (
            "\u2801" <= first <= "\u28ff"
            or (command == "claude" and first in CLAUDE_WORKING_TITLE_FRAMES)
        )
    )


def _is_copilot_pane(command: str, title: str) -> bool:
    if command == COPILOT_COMMAND:
        return True
    normalized_title = title.casefold()
    return command == COPILOT_NODE_COMMAND and (
        normalized_title == COPILOT_TITLE
        or normalized_title.endswith(f" - {COPILOT_TITLE}")
    )


def _is_dsh_tui_pane(command: str, title: str) -> bool:
    return command in DSH_TUI_COMMANDS or (
        command in DSH_TUI_RUNTIME_COMMANDS
        and bool(DSH_TUI_TITLE_PATTERN.match(title.strip()))
    )


def classify_agent_type(pane: Pane | None) -> AgentType | None:
    if pane is None or pane.dead:
        return None
    command = pane.command.casefold()
    if command in DIRECT_AGENT_TYPES:
        return DIRECT_AGENT_TYPES[command]
    if OPENCODE_COMMAND_PATTERN.fullmatch(command):
        return "opencode"
    if command in CURSOR_COMMANDS:
        return "cursor"
    if _is_copilot_pane(command, pane.title):
        return "copilot"
    if _is_dsh_tui_pane(command, pane.title):
        return "dsh-tui"
    return None


def _classify_copilot_state(
    pane: Pane, visible_screen: str | None, now: float | None
) -> AgentState:
    if visible_screen is None:
        return AgentState("unknown", "Copilot screen capture is unavailable")

    footer = _rendered_lines(visible_screen)[-COPILOT_FOOTER_LINES:]
    # Read bottom-up so the current footer outranks identical text quoted in the
    # most recent transcript entry.
    for line in reversed(footer):
        if COPILOT_WORKING_PATTERN.search(line):
            if _activity_is_stale(pane, now):
                return AgentState("unknown", "Agent activity indicator is stale")
            return AgentState("working", "Copilot is running a turn")
        if COPILOT_IDLE_PATTERN.search(line):
            return AgentState("waiting_human", "Copilot is idle at its input prompt")

    if COPILOT_DECISION_PATTERN.search("\n".join(footer)):
        return AgentState("waiting_human", "Copilot is waiting on a selection")
    return AgentState("unknown", "Copilot footer state signal is not recognized")


def _cursor_prompt_index(footer: list[str]) -> int:
    for index in reversed(range(len(footer))):
        if CURSOR_PROMPT_MARKER in footer[index]:
            return index
    return len(footer) - 1


def _cursor_turn_is_live(footer: list[str], prompt: int) -> bool:
    if CURSOR_RUNNING_PATTERN.search("\n".join(footer)):
        return True
    spinner = footer[max(0, prompt - CURSOR_STATUS_LOOKBACK) : prompt]
    return any(CURSOR_SPINNER_PATTERN.match(line) for line in spinner)


def _classify_cursor_state(
    pane: Pane, visible_screen: str | None, now: float | None
) -> AgentState:
    # Cursor titles its pane after the conversation, so only the screen tells a
    # live turn apart from an idle prompt.
    if visible_screen is None:
        return AgentState("unknown", "Cursor screen capture is unavailable")
    footer = _rendered_lines(visible_screen)[-CURSOR_FOOTER_LINES:]
    prompt = _cursor_prompt_index(footer)
    if prompt >= 0 and CURSOR_DECISION_PATTERN.search(footer[prompt]):
        return AgentState("waiting_human", "Cursor is waiting on an approval decision")
    if not _cursor_turn_is_live(footer, prompt):
        return AgentState("waiting_human", "Cursor is idle at its input prompt")
    if _activity_is_stale(pane, now):
        return AgentState("unknown", "Agent activity indicator is stale")
    command_wait = _command_wait_state(visible_screen)
    if command_wait:
        return command_wait
    return AgentState("working", "Cursor is running a turn")


def _grok_screen_state(screen: str) -> AgentState | None:
    lines = _rendered_lines(screen)
    prompt = next(
        (index for index in reversed(range(len(lines)))
         if GROK_PROMPT_PATTERN.match(lines[index])),
        -1,
    )
    if prompt < 0:
        return None
    bottom = next(
        (index for index in reversed(range(prompt + 1, len(lines)))
         if lines[index].lstrip().startswith("╰")),
        -1,
    )
    if bottom < 0:
        return None
    top = prompt - 1 if prompt and lines[prompt - 1].lstrip().startswith("╭") else prompt
    controls = " ".join(lines[bottom + 1 :])

    # Read only a contiguous task panel attached to this input box. Completed
    # rows use settled glyphs; the four working glyphs animate during a task.
    # Scan all its rows so a long panel cannot hide a running command.
    tasks: list[re.Match[str]] = []
    for index in reversed(range(top)):
        line = lines[index]
        if not line.strip():
            continue
        if GROK_TASK_HEADER_PATTERN.fullmatch(line):
            running = [task for task in tasks
                       if task.group("frame") in GROK_WORKING_TASK_FRAMES]
            if any(task.group("kind").casefold() == "run" for task in running):
                return AgentState("running_command", "Grok has a running terminal task")
            if running:
                return AgentState("working", "Grok has active background tasks")
            break
        match = GROK_TASK_ROW_PATTERN.fullmatch(line)
        if not match:
            break
        tasks.append(match)

    if GROK_RUNNING_CONTROL_PATTERN.search(controls):
        return AgentState("working", "Grok is running a turn")
    for line in reversed(lines[:top]):
        if GROK_LIVE_STATUS_PATTERN.fullmatch(line):
            return AgentState("working", "Grok has a live activity footer")
        # A new transcript block separates historical status text from the
        # current footer, including when the transcript quotes an old spinner.
        if line.lstrip().startswith(("◆", "┃", "│ ❯")):
            break
    # Grok 1.0.62 can omit the shortcut hints. Its complete, model-labelled
    # composer still identifies an idle prompt. Require it at the screen's end
    # (apart from the version label), so a quoted prompt cannot imply readiness.
    complete_composer = (
        top < prompt
        and bool(GROK_MODEL_BORDER_PATTERN.fullmatch(lines[bottom]))
    )
    quiet_composer = complete_composer and (
        not controls.strip() or GROK_VERSION_FOOTER_PATTERN.fullmatch(controls)
    )
    # Browsing the completed transcript replaces the input-mode hints with
    # navigation keys. Require the whole footer below a complete composer so
    # quoted UI or later transcript text cannot become a false Ready signal.
    browse_composer = complete_composer and GROK_BROWSE_FOOTER_PATTERN.fullmatch(controls)
    if GROK_INPUT_FOOTER_PATTERN.search(controls) or quiet_composer or browse_composer:
        return AgentState("waiting_human", "Grok is paused at its input prompt")
    return None


def _classify_grok_state(
    pane: Pane, visible_screen: str | None, now: float | None
) -> AgentState:
    screen_state = _grok_screen_state(visible_screen) if visible_screen is not None else None
    live_title = _title_has_live_activity("grok", pane.title)
    if live_title or (screen_state and screen_state.name != "waiting_human"):
        if _activity_is_stale(pane, now):
            return AgentState("unknown", "Agent activity indicator is stale")
        if screen_state and screen_state.name == "running_command":
            return screen_state
        if visible_screen:
            command_wait = _command_wait_state(visible_screen)
            if command_wait:
                return command_wait
        return screen_state if screen_state and screen_state.name == "working" else AgentState(
            "working", "Live agent activity indicator"
        )
    if screen_state:
        return screen_state
    if visible_screen is None:
        return AgentState("unknown", "Grok screen capture is unavailable")
    return AgentState("unknown", "Grok footer state signal is not recognized")


def _pi_screen_state(lines: list[str], _title: str) -> AgentState:
    footer = lines[-SCREEN_TAIL_LINES:]
    if any(PI_DECISION_PATTERN.search(line) for line in footer[-6:]):
        return AgentState("waiting_human", "Pi is waiting on a selection")
    usage_row = next(
        (index for index in reversed(range(max(0, len(lines) - 5), len(lines)))
         if PI_CONTEXT_PATTERN.search(lines[index])),
        -1,
    )
    bottom = usage_row - 2  # Pi puts its working directory and context usage after the editor.
    if bottom < 1 or not PI_RULE_PATTERN.fullmatch(lines[bottom]):
        return AgentState("unknown", "Pi input controls are not recognized")
    for top in reversed(range(bottom)):
        if PI_ACTIVE_RULE_PATTERN.fullmatch(lines[top]):
            return AgentState("working", "Pi is running a turn")
        if PI_RULE_PATTERN.fullmatch(lines[top]):
            # The live shell widget prints its spinner above the editor.
            if any(PI_COMMAND_PATTERN.fullmatch(line) for line in lines[max(0, top - 4):top]):
                return AgentState("running_command", "Pi is running a terminal command")
            return AgentState("waiting_human", "Pi is idle at its input prompt")
    return AgentState("unknown", "Pi input controls are not recognized")


def _omp_has_ruled_composer(footer: list[str]) -> bool:
    # The editor sits between horizontal rules, with an optional status line below it.
    return any(PROMPT_RULE_PATTERN.fullmatch(line) for line in footer[-2:]) and any(
        OMP_EDITOR_RULE_PATTERN.fullmatch(rule) and OMP_EDITOR_PROMPT_PATTERN.match(prompt)
        for rule, prompt in pairwise(footer[:-1])
    )


def _omp_screen_state(lines: list[str], title: str) -> AgentState:
    title_match = OMP_TITLE_PATTERN.match(title)
    title_state = title_match["state"] if title_match else None
    footer = lines[-SCREEN_TAIL_LINES:]
    if title_state == "!" or (
        any(line.lstrip().startswith("╭─ Allow tool:") for line in footer)
        and any("approve · ⎋ deny" in line for line in footer)
    ):
        return AgentState("waiting_human", "OMP is waiting on an approval or response")
    if any(OMP_COMMAND_PATTERN.fullmatch(line) for line in footer[-8:]):
        return AgentState("running_command", "OMP is running a terminal command")
    if title_state not in {None, ">"} or any(line.strip() == "⎋ Working…" for line in footer[-6:]):
        return AgentState("working", "OMP is running a turn")
    if any("Select provider to login" in line for line in footer):
        return AgentState("waiting_human", "OMP is waiting for provider setup")
    if (title_state == ">" or title.startswith("π:")) and (
        any(OMP_COMPOSER_PATTERN.match(line) for line in footer[-4:])
        or _omp_has_ruled_composer(footer)
    ):
        return AgentState("waiting_human", "OMP is idle at its input prompt")
    return AgentState("unknown", "OMP input controls are not recognized")


def _opencode_screen_state(lines: list[str], title: str) -> AgentState:
    footer = lines[-6:]
    footer_text = " ".join(line.strip() for line in footer)
    if OPENCODE_PERMISSION_PATTERN.search(footer_text):
        return AgentState("waiting_human", "OpenCode is waiting on an approval decision")
    open_code_title = title == "OpenCode" or title.startswith("OC | ")
    if open_code_title and any(OPENCODE_SELECTOR_PATTERN.fullmatch(line) for line in lines):
        return AgentState("waiting_human", "OpenCode is waiting on a selection")
    # OpenCode shows a spinner in the header just before the interrupt hint
    # reaches the footer on a new turn.
    if open_code_title and any(
        OPENCODE_BUSY_HEADER_PATTERN.fullmatch(line) for line in lines[:3]
    ):
        return AgentState("working", "OpenCode is running a turn")
    # The command hint can share the control row with workspace and session details.
    command_hint_below_composer = (
        open_code_title
        and len(footer) >= 3
        and footer[-3].lstrip().startswith("┃")
        and bool(OPENCODE_COMPOSER_RULE_PATTERN.fullmatch(footer[-2]))
        and bool(OPENCODE_COMMAND_HINT_PATTERN.search(footer[-1]))
    )
    for offset, line in enumerate(reversed(footer)):
        if (
            (offset == 0 and command_hint_below_composer)
            or OPENCODE_FOOTER_PATTERN.search(line)
            or OPENCODE_MINI_FOOTER_PATTERN.search(line)
        ):
            if OPENCODE_ACTIVITY_PATTERN.search(line):
                return AgentState("working", "OpenCode is running a turn")
            return AgentState("waiting_human", "OpenCode is idle at its input prompt")
        if OPENCODE_ACTIVITY_BAR_PATTERN.match(line):
            return AgentState("working", "OpenCode is running a turn")
    # OpenCode drops its shortcut hints when the pane is narrow.
    if (
        open_code_title and footer and OPENCODE_COMPOSER_RULE_PATTERN.fullmatch(footer[-1])
        and any(line.lstrip().startswith("┃ ") for line in footer[:-1])
    ):
        return AgentState("waiting_human", "OpenCode is idle at its input prompt")
    return AgentState("unknown", "OpenCode input controls are not recognized")


def _agy_screen_state(lines: list[str], _title: str) -> AgentState:
    footer = lines[-SCREEN_TAIL_LINES:]
    if any("Select login method:" in line for line in footer) and any(
        "You are currently not signed in." in line for line in footer
    ):
        return AgentState("waiting_human", "Antigravity CLI is waiting for sign-in")
    if any("Yes, and always allow" in line for line in footer) and any(
        "No, deny access" in line for line in footer
    ):
        return AgentState("waiting_human", "Antigravity CLI is waiting on an approval decision")
    controls = AGY_FOOTER_PATTERN.match(footer[-1]) if footer else None
    bottom_rule = len(footer) - 2
    if len(footer) < 4 or controls is None or not PROMPT_RULE_PATTERN.fullmatch(footer[bottom_rule]):
        return AgentState("unknown", "Antigravity CLI input controls are not recognized")
    background_running = False
    for index in reversed(range(bottom_rule)):
        if not PROMPT_RULE_PATTERN.fullmatch(footer[index]):
            continue
        if not AGY_PROMPT_PATTERN.match(footer[index + 1]):
            # The task panel can sit between the composer and its shortcut hint.
            tasks = [AGY_TASK_ROW_PATTERN.fullmatch(line) for line in footer[index + 1:bottom_rule]]
            if not tasks or any(task is None for task in tasks):
                break
            background_running |= any(
                task is not None and task["icon"] == "●" and task["task"].rstrip().endswith(" running")
                for task in tasks
            )
            bottom_rule = index
            continue
        for line in reversed(footer[max(0, index - 6):index]):
            if not line.strip() or AGY_CHECKLIST_PATTERN.fullmatch(line):
                continue
            activity = AGY_ACTIVITY_PATTERN.fullmatch(line)
            if activity and activity["operation"].casefold() == "running command":
                return AgentState("running_command", "Antigravity CLI is running a terminal command")
            if activity or line.strip() == "Press esc to interrupt generation.":
                return AgentState("working", "Antigravity CLI is running a turn")
            break
        if controls["active"]:
            return AgentState("working", "Antigravity CLI is running a turn")
        if background_running:
            return AgentState("running_command", "Antigravity CLI has a running background command")
        return AgentState("waiting_human", "Antigravity CLI is idle at its input prompt")
    return AgentState("unknown", "Antigravity CLI input controls are not recognized")


SCREEN_AGENT_CLASSIFIERS = {
    "pi": _pi_screen_state,
    "omp": _omp_screen_state,
    "opencode": _opencode_screen_state,
    "agy": _agy_screen_state,
}


def classify_agent_state(
    pane: Pane | None,
    visible_screen: str | None = None,
    now: float | None = None,
) -> AgentState:
    if pane is None:
        return AgentState("other", "Session has no panes")
    if pane.dead:
        return AgentState("unknown", "The active pane has exited")

    command = pane.command.lower()
    agent_type = classify_agent_type(pane)
    if agent_type is None:
        return AgentState("other", "No agent activity signal")
    screen_classifier = SCREEN_AGENT_CLASSIFIERS.get(agent_type)
    if screen_classifier:
        state = screen_classifier(_rendered_lines(visible_screen or ""), pane.title.strip())
        if state.name in {"working", "running_command"} and _activity_is_stale(pane, now):
            return AgentState("unknown", "Agent activity indicator is stale")
        return state
    if agent_type == "cursor":
        return _classify_cursor_state(pane, visible_screen, now)
    if agent_type == "copilot":
        return _classify_copilot_state(pane, visible_screen, now)
    if agent_type == "grok":
        return _classify_grok_state(pane, visible_screen, now)
    if agent_type == "dsh-tui":
        title = pane.title.strip()
        if not DSH_TUI_TITLE_PATTERN.match(title):
            return AgentState("unknown", "DSH TUI title state signal is not recognized")
        if title.startswith("✦"):
            return AgentState("waiting_human", "DSH TUI is idle at its input prompt")

    if command == "claude" and visible_screen:
        if _claude_has_background_shell(visible_screen):
            return AgentState("running_command", "Claude has a running background shell")
        if (
            _claude_turn_is_live(visible_screen)
            and _claude_has_foreground_command(visible_screen)
        ):
            if _activity_is_stale(pane, now):
                return AgentState("unknown", "Agent activity indicator is stale")
            return AgentState("running_command", "Claude is running a terminal command")
        if _claude_has_running_agents(visible_screen):
            if _activity_is_stale(pane, now):
                # Explicit background waits can legitimately stop redrawing,
                # unlike the elapsed counters on current worker rows.
                return _claude_background_work_state(visible_screen) or AgentState(
                    "unknown", "Agent activity indicator is stale"
                )
            return AgentState("working", "Claude has active background agents")

    title = pane.title.strip()
    if _title_has_live_activity(command, title):
        if command == "claude" and visible_screen:
            # Long background waits can stop updating tmux's activity timestamp.
            background_state = _claude_background_work_state(visible_screen)
            if background_state:
                return background_state
        if _activity_is_stale(pane, now):
            return AgentState("unknown", "Agent activity indicator is stale")
        if visible_screen and command != "claude":
            command_wait = _command_wait_state(visible_screen)
            if command_wait:
                return command_wait
        return AgentState("working", "Live agent activity indicator")

    if command == "claude" and title.startswith(CLAUDE_AMBIGUOUS_TITLE_FRAME):
        if visible_screen:
            background_state = _claude_background_work_state(visible_screen)
            if background_state:
                return background_state
        if visible_screen and _claude_turn_is_live(visible_screen):
            if _activity_is_stale(pane, now):
                return AgentState("unknown", "Agent activity indicator is stale")
            return AgentState("working", "Claude is running a turn")
        return AgentState("waiting_human", "Claude is paused at its input prompt")
    if command == "claude" and visible_screen:
        # ``claude attach`` can leave the title at a hostname, so inspect the
        # rendered footer when the title has no state signal of its own.
        background_state = _claude_background_work_state(visible_screen)
        if background_state:
            return background_state
        if _claude_turn_is_live(visible_screen):
            if _activity_is_stale(pane, now):
                return AgentState("unknown", "Agent activity indicator is stale")
            return AgentState("working", "Claude is running a turn")
        if _claude_prompt_is_ready(visible_screen):
            return AgentState("waiting_human", "Claude is paused at its input prompt")
    if command == "codex" and title:
        return AgentState("waiting_human", "Codex is paused at its input prompt")
    return AgentState("unknown", "Agent state signal is not recognized")


def _needs_screen_capture(pane: Pane, state: AgentState) -> bool:
    if pane.dead:
        return False
    command = pane.command.lower()
    return (
        state.name in {"working", "running_command"}
        or classify_agent_type(pane) in SCREEN_AGENT_CLASSIFIERS
        or _is_copilot_pane(command, pane.title)
        or command in CURSOR_COMMANDS
        or command == "grok"
        or (command == "claude" and _title_has_live_activity(command, pane.title))
        or (
            command == "claude"
            and pane.title.strip().startswith(CLAUDE_AMBIGUOUS_TITLE_FRAME)
        )
        # A Claude pane with a non-Claude title (for example ``claude attach``)
        # needs a screen capture to determine whether its prompt is idle or live.
        or (command == "claude" and state.name == "unknown")
    )


class AgentStateDetector:
    def __init__(self, cache_seconds: float = 1.0, capture_concurrency: int = 6):
        self.cache_seconds = cache_seconds
        self._capture_limit = asyncio.Semaphore(capture_concurrency)
        self._cache: dict[str, CachedState] = {}

    async def detect_sessions(
        self, tmux: TmuxClient, sessions: list[Session]
    ) -> dict[str, AgentState]:
        now = time.time()
        monotonic_now = time.monotonic()
        results: dict[str, AgentState] = {}
        captures: list[tuple[str, Pane]] = []

        for session in sessions:
            pane = session.active_pane
            initial = classify_agent_state(pane, now=now)
            if pane is None or not _needs_screen_capture(pane, initial):
                results[session.name] = initial
                continue
            cached = self._cache.get(pane.id)
            if cached and cached.expires_at > monotonic_now:
                results[session.name] = cached.state
            else:
                captures.append((session.name, pane))

        async def inspect(session_name: str, pane: Pane) -> None:
            try:
                async with self._capture_limit:
                    screen = await tmux.capture_visible(pane.id)
            except TmuxError:
                state = classify_agent_state(pane, now=now)
            else:
                state = classify_agent_state(pane, visible_screen=screen, now=now)
            results[session_name] = state
            self._cache[pane.id] = CachedState(
                expires_at=time.monotonic() + self.cache_seconds,
                state=state,
            )

        await asyncio.gather(*(inspect(name, pane) for name, pane in captures))
        live_panes = {pane.id for session in sessions if (pane := session.active_pane)}
        self._cache = {
            pane_id: cached
            for pane_id, cached in self._cache.items()
            if pane_id in live_panes and cached.expires_at > monotonic_now
        }
        return results
