import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { getLiveSession } from "./api";
import { subscribeToSessionInventory } from "./sessionInventory";
import type { Session } from "./types";

/** Keep the view's inventory connection alive while its selected session changes. */
export function useConsoleSession(
  sessionName: string,
  snapshot: Session | null | undefined,
  onSessionsChange?: (sessions: Session[]) => void,
  openFreshSession = false,
) {
  const [inventory, setInventory] = useState<Session[] | null>(null);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [target, setTarget] = useState({
    name: sessionName, lookup: snapshot === undefined && openFreshSession,
  });
  const [liveLookup, setLiveLookup] = useState<{
    target: typeof target;
    session: Session | null;
    error: string | null;
  } | null>(null);
  const [editedSnapshot, setEditedSnapshot] = useState<{
    source: Session | null;
    session: Session | null;
  } | null>(null);
  const onSessionsChangeRef = useRef(onSessionsChange);
  onSessionsChangeRef.current = onSessionsChange;
  const ownsInventory = snapshot === undefined;

  const listed = inventory?.find((item) => item.name === sessionName);
  if (target.name !== sessionName) {
    setTarget({ name: sessionName, lookup: ownsInventory && !listed });
  }

  useEffect(() => {
    if (!ownsInventory) return;
    return subscribeToSessionInventory({
      onSessions: (sessions) => {
        setInventory(sessions);
        setInventoryError(null);
        onSessionsChangeRef.current?.(sessions);
      },
      onError: (error) => setInventoryError(
        error instanceof Error ? error.message : "Unable to load session",
      ),
    });
  }, [ownsInventory]);

  useEffect(() => {
    if (!ownsInventory || !target.lookup) return;
    const controller = new AbortController();
    void getLiveSession(target.name, controller.signal).then((session) => {
      if (!controller.signal.aborted) setLiveLookup({ target, session, error: null });
    }).catch(() => {
      if (!controller.signal.aborted) setLiveLookup({
        target, session: null, error: "Unable to verify this tmux session. Reload to try again.",
      });
    });
    return () => controller.abort();
  }, [ownsInventory, target]);

  // Once the shared inventory observes the target, let it report subsequent
  // changes or removal. Until then, an older replay cannot erase the lookup.
  if (target.name === sessionName && target.lookup && listed) {
    setTarget({ name: sessionName, lookup: false });
  }
  const resolved = liveLookup?.target === target ? liveLookup : null;
  const targeted = ownsInventory && target.lookup;
  const source = ownsInventory ? listed ?? (targeted ? resolved?.session : null) ?? null
    : snapshot?.name === sessionName ? snapshot : null;
  const session = editedSnapshot?.source === source
    ? editedSnapshot.session
    : source;

  const setSession = useCallback((update: SetStateAction<Session | null>) => {
    const apply = (current: Session | null) => (
      typeof update === "function" ? update(current) : update
    );
    if (ownsInventory && !targeted) {
      setInventory((current) => current?.map((item) => (
        item.name === sessionName ? apply(item) : item
      )).filter((item): item is Session => item !== null) ?? null);
    } else {
      setEditedSnapshot((current) => ({
        source,
        session: apply(current?.source === source ? current.session : source),
      }));
    }
  }, [ownsInventory, sessionName, source, targeted]);

  const lookupError = session ? null
    : targeted
      ? resolved?.error ?? (resolved ? "This tmux session no longer exists." : null)
    : !ownsInventory || inventory !== null
      ? "This tmux session no longer exists."
      : inventoryError;

  return { session, setSession, lookupError };
}
