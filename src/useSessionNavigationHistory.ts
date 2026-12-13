import { useCallback, useEffect, useRef, useState } from "react";

const MAX_SESSION_VISITS = 100;

interface RecentSessionOrder {
  workspaceKey: string;
  recentSessions: string[];
  index: number;
}

interface VisitHistory extends RecentSessionOrder {
  kind: "visits";
  visits: string[];
}

interface EditedHistory extends RecentSessionOrder {
  kind: "edited";
  currentSession: string | null;
  // If the current session was removed, index marks the gap before the next Back target.
}

type SessionNavigationHistory = VisitHistory | EditedHistory;
type Direction = "back" | "forward";

function emptyHistory(workspaceKey: string): VisitHistory {
  return { kind: "visits", workspaceKey, visits: [], index: -1, recentSessions: [] };
}

function reconcileHistory(
  history: SessionNavigationHistory,
  workspaceKey: string,
  activeSession: string | null,
  openSessions: readonly string[],
): SessionNavigationHistory {
  const source = history.workspaceKey === workspaceKey
    ? history
    : emptyHistory(workspaceKey);
  const available = new Set(openSessions);
  if (source.kind === "edited") return reconcileEditedHistory(source, activeSession, available);
  const visits: string[] = [];
  let index = -1;
  source.visits.forEach((name, sourceIndex) => {
    if (!available.has(name)) return;
    // Closing a tab can make two visits to the same session adjacent.
    if (visits.at(-1) !== name) visits.push(name);
    if (sourceIndex <= source.index) index = visits.length - 1;
  });
  if (activeSession && visits[index] !== activeSession) {
    visits.splice(index + 1);
    visits.push(activeSession);
    if (visits.length > MAX_SESSION_VISITS) visits.shift();
    index = visits.length - 1;
  }
  const recentSessions = source.recentSessions.filter((name) => name !== activeSession && available.has(name));
  if (activeSession && available.has(activeSession)) {
    recentSessions.unshift(activeSession);
    if (recentSessions.length > MAX_SESSION_VISITS) recentSessions.pop();
  }
  return source.index === index
    && source.visits.length === visits.length
    && source.visits.every((name, position) => name === visits[position])
    && source.recentSessions.length === recentSessions.length
    && source.recentSessions.every((name, position) => name === recentSessions[position])
    ? source
    : { kind: "visits", workspaceKey, visits, index, recentSessions };
}

function reconcileEditedHistory(
  history: EditedHistory,
  activeSession: string | null,
  available: ReadonlySet<string>,
): EditedHistory {
  let index = 0;
  const recentSessions = history.recentSessions.filter((name, position) => {
    if (!available.has(name)) return false;
    if (position < history.index) index += 1;
    return true;
  });
  if (!activeSession || !available.has(activeSession) || history.currentSession === activeSession) {
    return recentSessions.length === history.recentSessions.length ? history : { ...history, index, recentSessions };
  }

  const existingIndex = recentSessions.indexOf(activeSession);
  if (existingIndex >= 0) {
    index = existingIndex;
  } else {
    recentSessions.splice(index, 0, activeSession);
    if (recentSessions.length > MAX_SESSION_VISITS) {
      // Keep the new visit and its neighbors when the list is full.
      if (index <= MAX_SESSION_VISITS / 2) recentSessions.pop();
      else {
        recentSessions.shift();
        index -= 1;
      }
    }
  }
  return { ...history, index, recentSessions, currentSession: activeSession };
}

function editableOrder(history: SessionNavigationHistory): EditedHistory {
  if (history.kind === "edited") return history;
  const currentSession = history.visits[history.index] ?? null;
  return {
    kind: "edited",
    workspaceKey: history.workspaceKey,
    recentSessions: history.recentSessions,
    currentSession,
    index: currentSession === null ? 0 : Math.max(0, history.recentSessions.indexOf(currentSession)),
  };
}

function navigationTarget(history: SessionNavigationHistory, direction: Direction) {
  const { index } = history;
  if (history.kind === "visits") {
    const target = index + (direction === "back" ? -1 : 1);
    return { index: target, name: history.visits[target] ?? null };
  }
  const hasCurrent = history.recentSessions[index] === history.currentSession;
  const target = direction === "forward" ? index - 1 : index + (hasCurrent ? 1 : 0);
  return { index: target, name: history.recentSessions[target] ?? null };
}

/** Page-local history, independent of tab order and browser route entries. */
export function useSessionNavigationHistory(
  workspaceKey: string,
  activeSession: string | null,
  openSessions: readonly string[],
) {
  const [history, setHistory] = useState<SessionNavigationHistory>(() => (
    reconcileHistory(emptyHistory(workspaceKey), workspaceKey, activeSession, openSessions)
  ));
  const historyRef = useRef(history);
  const updateHistory = useCallback((next: SessionNavigationHistory) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  useEffect(() => {
    updateHistory(reconcileHistory(historyRef.current, workspaceKey, activeSession, openSessions));
  }, [workspaceKey, activeSession, openSessions, updateHistory]);

  const navigate = useCallback((direction: Direction) => {
    const current = historyRef.current;
    if (current.workspaceKey !== workspaceKey) return null;
    const { index, name } = navigationTarget(current, direction);
    if (!name || !openSessions.includes(name)) return null;
    updateHistory(current.kind === "visits" ? { ...current, index } : { ...current, index, currentSession: name });
    return name;
  }, [workspaceKey, openSessions, updateHistory]);

  const reorder = useCallback((name: string, targetName: string) => {
    const current = historyRef.current;
    if (current.workspaceKey !== workspaceKey || name === targetName) return;
    const from = current.recentSessions.indexOf(name);
    const to = current.recentSessions.indexOf(targetName);
    if (from < 0 || to < 0) return;
    const edited = editableOrder(current);
    const recentSessions = [...edited.recentSessions];
    recentSessions.splice(from, 1);
    recentSessions.splice(to, 0, name);
    const currentIndex = edited.currentSession === null ? -1 : recentSessions.indexOf(edited.currentSession);
    let index = edited.index;
    if (currentIndex >= 0) index = currentIndex;
    else {
      if (from < index) index -= 1;
      if (to < index) index += 1;
    }
    updateHistory({ ...edited, recentSessions, index });
  }, [workspaceKey, updateHistory]);

  const remove = useCallback((name: string) => {
    const current = historyRef.current;
    if (current.workspaceKey !== workspaceKey) return;
    const removed = current.recentSessions.indexOf(name);
    if (removed < 0) return;
    const edited = editableOrder(current);
    updateHistory({
      ...edited,
      recentSessions: edited.recentSessions.filter((session) => session !== name),
      index: removed < edited.index ? edited.index - 1 : edited.index,
    });
  }, [workspaceKey, updateHistory]);

  const rename = useCallback((previousName: string, nextName: string) => {
    const current = historyRef.current;
    const renameVisit = (name: string) => name === previousName ? nextName : name;
    if (current.kind === "edited") {
      if (previousName !== current.currentSession && !current.recentSessions.includes(previousName)) return;
      const recentSessions = [...new Set(current.recentSessions.map(renameVisit))];
      const currentSession = current.currentSession === null ? null : renameVisit(current.currentSession);
      const currentIndex = currentSession === null ? -1 : recentSessions.indexOf(currentSession);
      const index = currentIndex >= 0 ? currentIndex
        : new Set(current.recentSessions.slice(0, current.index).map(renameVisit)).size;
      updateHistory({ ...current, currentSession, recentSessions, index });
      return;
    }
    if (!current.visits.includes(previousName) && !current.recentSessions.includes(previousName)) return;
    updateHistory({
      ...current,
      visits: current.visits.map(renameVisit),
      recentSessions: [...new Set(current.recentSessions.map(renameVisit))],
    });
  }, [updateHistory]);

  const inWorkspace = history.workspaceKey === workspaceKey;
  return {
    previousSession: inWorkspace ? navigationTarget(history, "back").name : null,
    nextSession: inWorkspace ? navigationTarget(history, "forward").name : null,
    recentSessions: inWorkspace ? history.recentSessions : [],
    navigate,
    rename,
    reorder,
    remove,
  };
}
