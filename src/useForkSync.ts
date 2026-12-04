import { useCallback, useEffect, useRef, useState } from "react";
import {
  ForkSyncPeer,
  forkSyncGroupFromSearch,
  forkSyncSelectionKey,
  newForkSyncId,
  searchWithForkSyncGroup,
  storeForkSyncSnapshot,
  readForkSyncSnapshot,
  type ForkSyncSelection,
} from "./forkSync";
import { enableLocalViewPreferences } from "./viewPreferences";
import { workspaceHref, workspaceSearchFromLocation } from "./workspaceUrl";

const UNLINKED_PREFIX = "muxdeck-fork-sync-unlinked:";

function unlinked(group: string): boolean {
  try { return window.sessionStorage.getItem(`${UNLINKED_PREFIX}${group}`) === "1"; }
  catch { return false; }
}

function sharedStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function useForkSync(
  search: string,
  selection: ForkSyncSelection | null,
  onSelection: (selection: ForkSyncSelection) => void,
  onSearchChange: (search: string) => void,
  paused = false,
  desktopPair: string | null = null,
) {
  const requestedGroup = forkSyncGroupFromSearch(search);
  const browserGroup = requestedGroup && !unlinked(requestedGroup) ? requestedGroup : null;
  const group = desktopPair ? `desktop:${desktopPair}` : browserGroup;
  const [sender] = useState(newForkSyncId);
  const [newGroup, setNewGroup] = useState(newForkSyncId);
  const [problem, setProblem] = useState<string | null>(null);
  const peer = useRef<ForkSyncPeer | null>(null);
  const skipInitialPublish = useRef(false);
  const selectionRef = useRef(selection);
  const onSelectionRef = useRef(onSelection);
  selectionRef.current = selection;
  onSelectionRef.current = onSelection;
  const selectionKey = selection ? forkSyncSelectionKey(selection) : null;
  const supported = typeof window.BroadcastChannel === "function";

  useEffect(() => {
    if (requestedGroup && !browserGroup) onSearchChange(searchWithForkSyncGroup(search, null));
  }, [requestedGroup, browserGroup, search, onSearchChange]);

  useEffect(() => {
    if (!group || !supported || paused) return;
    let connection: ForkSyncPeer;
    try {
      connection = new ForkSyncPeer(
        group, sender, new BroadcastChannel(`muxdeck-fork-sync:${group}`), sharedStorage(),
        (next) => onSelectionRef.current(next),
      );
      peer.current = connection;
      // connect() may restore a newer cached view. The first effect still has
      // the old URL's selection until that navigation has rendered.
      skipInitialPublish.current = true;
      connection.connect();
      if (!connection.snapshot && selectionRef.current) connection.select(selectionRef.current);
      setProblem(null);
    } catch {
      peer.current?.close();
      peer.current = null;
      setProblem("This browser could not connect linked tabs.");
      return;
    }
    const refresh = () => connection.requestSelection();
    const refreshVisible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshVisible);
      connection.close();
      if (peer.current === connection) peer.current = null;
    };
  }, [group, sender, supported, paused]);

  useEffect(() => {
    if (skipInitialPublish.current) {
      skipInitialPublish.current = false;
      return;
    }
    if (selectionRef.current && peer.current?.group === group) {
      peer.current.select(selectionRef.current);
    }
  }, [group, selectionKey]);

  const prepareFork = useCallback(() => {
    const current = selectionRef.current;
    if (!current || !supported || paused || desktopPair) return window.location.href;
    const nextGroup = browserGroup ?? newGroup;
    const storage = sharedStorage();
    if (peer.current?.group === nextGroup) peer.current.select(current, true);
    else {
      const previous = readForkSyncSnapshot(nextGroup, storage);
      storeForkSyncSnapshot(nextGroup, {
        version: 1, sequence: (previous?.sequence ?? 0) + 1, sender, updatedAt: Date.now(), selection: current,
      }, storage);
    }
    const nextSearch = searchWithForkSyncGroup(workspaceSearchFromLocation(window.location), nextGroup);
    onSearchChange(nextSearch);
    enableLocalViewPreferences();
    const destination = new URL(window.location.href);
    destination.href = new URL(workspaceHref(destination.pathname, nextSearch, destination.hash), destination).href;
    return destination.href;
  }, [browserGroup, newGroup, onSearchChange, sender, supported, paused, desktopPair]);

  const unlink = useCallback(() => {
    if (desktopPair) return;
    if (browserGroup) {
      try { window.sessionStorage.setItem(`${UNLINKED_PREFIX}${browserGroup}`, "1"); } catch { /* URL removal also detaches. */ }
    }
    peer.current?.close();
    peer.current = null;
    enableLocalViewPreferences();
    onSearchChange(searchWithForkSyncGroup(workspaceSearchFromLocation(window.location), null));
    setNewGroup(newForkSyncId());
  }, [browserGroup, onSearchChange, desktopPair]);

  const destination = new URL(window.location.href);
  destination.href = new URL(workspaceHref(
    destination.pathname, searchWithForkSyncGroup(search, browserGroup ?? newGroup), destination.hash,
  ), destination).href;
  return {
    desktopPaired: Boolean(desktopPair),
    linked: Boolean(browserGroup),
    active: Boolean(group) && supported && problem === null && !paused,
    available: supported && selection !== null && problem === null && !paused,
    href: destination.href,
    prepareFork,
    unlink,
    problem: paused ? "This view is disconnected." : problem ?? (!supported ? "This browser does not support linked tabs." : null),
  };
}
