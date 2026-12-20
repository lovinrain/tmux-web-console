import { describe, expect, it } from "vitest";
import {
  addWorkspaceTabsToGroup,
  appendWorkspaceSession,
  clearClosedWorkspaceHistory,
  closeWorkspaceSession,
  createSessionWorkspace,
  insertWorkspaceSessionAfter,
  isolatedWorkspaceSearch,
  moveWorkspaceTabGroup,
  moveWorkspaceSession,
  moveWorkspaceSessions,
  reparentWorkspaceSession,
  previousWorkspaceSibling,
  normalizeWorkspaceHierarchy,
  normalizeWorkspaceParents,
  removeWorkspaceSession,
  removeWorkspaceTabGroup,
  renameWorkspaceSession,
  restoreWorkspaceTabs,
  savedWorkspaceIdFromSearch,
  sameWorkspaceParents,
  searchWithSavedWorkspaceId,
  searchWithoutWorkspaceTabs,
  searchWithWorkspaceState,
  searchWithWorkspaceTabs,
  setWorkspaceTabGroup,
  setWorkspaceTabGroupCollapsed,
  sessionAfterClose,
  stableSortWorkspaceSessionsByWorkingState,
  visitWorkspaceSession,
  workspaceGroupsFromSearch,
  workspaceParentsFromSearch,
  workspaceSessionDepth,
  workspaceSessionTreeOrder,
  workspaceTabsFromSearch,
  type SessionWorkspaceState,
  type WorkspaceTabGroup,
} from "./workspaceState";

describe("workspace tab URL state", () => {
  it("round-trips ordered repeated tabs while preserving raw non-tab query pieces", () => {
    const original = "?kind=codex&raw=%2f%2F&flag&sort=state&tab=stale&sort=title";

    const serialized = searchWithWorkspaceTabs(original, ["zeta", "alpha", "third"]);

    expect(serialized).toBe(
      "?kind=codex&raw=%2f%2F&flag&sort=state&sort=title"
      + "&tab=zeta&tab=alpha&tab=third",
    );
    expect(workspaceTabsFromSearch(serialized)).toEqual(["zeta", "alpha", "third"]);
  });

  it("canonicalizes duplicate and empty tabs and appends a missing active session", () => {
    const nonCanonical = "?tab=alpha&tab=&tab=alpha&tab=beta";

    expect(workspaceTabsFromSearch(nonCanonical, "gamma")).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(workspaceTabsFromSearch(nonCanonical, "beta")).toEqual(["alpha", "beta"]);
    expect(searchWithWorkspaceTabs(nonCanonical, ["alpha", "", "alpha", "beta"]))
      .toBe("?tab=alpha&tab=beta");

    expect(restoreWorkspaceTabs(
      { openSessions: ["stale"], recentSessions: [], groups: [] },
      "gamma",
      ["alpha", "", "alpha", "beta"],
    )).toEqual({
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["gamma", "beta", "alpha"],
      groups: [],
    });
  });

  it("round-trips session names containing reserved and ambiguous ASCII characters", () => {
    const sessionNames = [
      "slash/name",
      "comma,name",
      "amp&name",
      "equals=name",
      "plus+name",
      "percent%name",
      "hash#name",
      "space name",
    ];

    const serialized = searchWithWorkspaceTabs("?keep=a+b", sessionNames);

    expect(serialized).toBe(
      "?keep=a+b&tab=slash%2Fname&tab=comma%2Cname&tab=amp%26name"
      + "&tab=equals%3Dname&tab=plus%2Bname&tab=percent%25name"
      + "&tab=hash%23name&tab=space%20name",
    );
    expect(workspaceTabsFromSearch(serialized)).toEqual(sessionNames);
  });

  it("removes every workspace tab without rewriting the remaining query", () => {
    const search = "?tab=alpha&kind=codex&%74ab=encoded&flag&tab=beta&empty=";

    expect(searchWithoutWorkspaceTabs(search)).toBe("?kind=codex&flag&empty=");
    expect(searchWithWorkspaceTabs(search, [])).toBe("?kind=codex&flag&empty=");
    expect(searchWithoutWorkspaceTabs("?tab=only")).toBe("");
  });

  it("round-trips one saved workspace binding without disturbing tabs or filters", () => {
    const original = "?kind=codex&workspace=old&tab=alpha&%77orkspace=duplicate";

    const bound = searchWithSavedWorkspaceId(original, "work/id #1");

    expect(bound).toBe("?kind=codex&tab=alpha&workspace=work%2Fid%20%231");
    expect(savedWorkspaceIdFromSearch(bound)).toBe("work/id #1");
    expect(searchWithSavedWorkspaceId(bound, null)).toBe("?kind=codex&tab=alpha");
    expect(savedWorkspaceIdFromSearch("?workspace=&workspace=ignored")).toBeNull();
  });

  it("isolates one requested tab from every saved workspace tab and group parameter", () => {
    const group = encodeURIComponent(JSON.stringify({
      id: "old_group",
      name: "Old group",
      color: "blue",
      collapsed: false,
      tabs: ["alpha", "beta"],
    }));
    const original = (
      "?kind=codex&raw=%2f%2F&flag&workspace=saved%2Fone"
      + `&tab=alpha&%74ab=beta&tab-group=${group}&%74ab-group=${group}`
      + "&empty=&%77orkspace=duplicate"
    );

    const isolated = isolatedWorkspaceSearch(original, ["requested"]);

    expect(isolated).toBe("?kind=codex&raw=%2f%2F&flag&empty=&tab=requested");
    expect(savedWorkspaceIdFromSearch(isolated)).toBeNull();
    expect(workspaceTabsFromSearch(isolated)).toEqual(["requested"]);
    expect(new URLSearchParams(isolated).getAll("tab-group")).toEqual([]);
  });

  it("encodes a special-character session name in an otherwise raw isolated query", () => {
    const sessionName = "work/name #1+%&=,";

    const isolated = isolatedWorkspaceSearch(
      "?keep=a+b&raw=%2f%2F&tab=stale&workspace=old",
      [sessionName],
    );

    expect(isolated).toBe(
      "?keep=a+b&raw=%2f%2F&tab=work%2Fname%20%231%2B%25%26%3D%2C",
    );
    expect(workspaceTabsFromSearch(isolated)).toEqual([sessionName]);
  });

  it("round-trips ordered tab groups without colliding with dashboard grouping", () => {
    const tabs = ["alpha", "beta", "gamma", "delta"];
    const groups = [
      {
        id: "build_group",
        name: "Build lane",
        color: "cyan" as const,
        collapsed: true,
        tabs: ["beta", "gamma"],
      },
    ];

    const serialized = searchWithWorkspaceState(
      "?group=agent&kind=claude&tab=old&tab-group=broken",
      tabs,
      groups,
    );

    expect(new URLSearchParams(serialized).get("group")).toBe("agent");
    expect(workspaceTabsFromSearch(serialized)).toEqual(tabs);
    expect(workspaceGroupsFromSearch(serialized, tabs)).toEqual(groups);
    expect(new URLSearchParams(serialized).getAll("tab-group")).toHaveLength(1);
    expect(searchWithoutWorkspaceTabs(serialized)).toBe("?group=agent&kind=claude");
  });

  it("drops malformed, overlapping, and non-contiguous URL groups", () => {
    const tabs = ["alpha", "beta", "gamma", "delta"];
    const invalid = encodeURIComponent(JSON.stringify({
      id: "first",
      name: "First",
      color: "blue",
      collapsed: false,
      tabs: ["alpha", "gamma"],
    }));
    const valid = encodeURIComponent(JSON.stringify({
      id: "second",
      name: "Second",
      color: "green",
      collapsed: false,
      tabs: ["beta", "gamma"],
    }));
    const serialized = `?tab-group=${invalid}&tab-group=${valid}`;

    expect(workspaceGroupsFromSearch(serialized, tabs)).toEqual([
      {
        id: "second",
        name: "Second",
        color: "green",
        collapsed: false,
        tabs: ["beta", "gamma"],
      },
    ]);
    expect(workspaceGroupsFromSearch("?tab-group=%7Bbad", tabs)).toEqual([]);
  });

  it("restores dashboard tabs without requiring or inventing an active session", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["stale"],
      recentSessions: ["previous", "alpha"],
      groups: [],
    };
    const orderedTabs = workspaceTabsFromSearch("?tab=alpha&tab=beta");

    const restored = restoreWorkspaceTabs(workspace, undefined, orderedTabs);

    expect(restored).toEqual({
      openSessions: ["alpha", "beta"],
      recentSessions: ["previous", "alpha", "beta"],
      groups: [],
    });
    expect(restoreWorkspaceTabs(restored, undefined, [])).toEqual({
      openSessions: [],
      recentSessions: ["previous", "alpha", "beta"],
      groups: [],
    });
  });

  it("preserves visit history, promotes the active session, and avoids duplicate recents", () => {
    const restored = restoreWorkspaceTabs(
      {
        openSessions: ["old"],
        recentSessions: ["old", "closed", "beta"],
        groups: [],
      },
      "gamma",
      ["alpha", "beta", "gamma"],
    );

    expect(restored).toEqual({
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["gamma", "old", "closed", "beta", "alpha"],
      groups: [],
    });
    expect(new Set(restored.recentSessions).size).toBe(restored.recentSessions.length);
    expect(restoreWorkspaceTabs(restored, "gamma", restored.openSessions)).toBe(restored);
  });

  it("preserves a collapsed active group while restoring URL or saved state", () => {
    const groups = [{
      id: "review",
      name: "Review",
      color: "orange" as const,
      collapsed: true,
      tabs: ["alpha", "beta"],
    }];
    const restored = restoreWorkspaceTabs(
      { openSessions: [], recentSessions: [], groups: [] },
      "alpha",
      ["alpha", "beta"],
      groups,
    );

    expect(restored.groups).toEqual(groups);
  });
});

describe("session workspace state", () => {
  it("starts empty or seeds the active session as both open and most recent", () => {
    expect(createSessionWorkspace()).toEqual({
      openSessions: [],
      recentSessions: [],
      groups: [],
    });
    expect(createSessionWorkspace("alpha")).toEqual({
      openSessions: ["alpha"],
      recentSessions: ["alpha"],
      groups: [],
    });
  });

  it("opens new visits, preserves tab order, and promotes revisits in MRU order", () => {
    const initial = createSessionWorkspace("alpha");
    const afterBeta = visitWorkspaceSession(initial, "beta");
    const afterGamma = visitWorkspaceSession(afterBeta, "gamma");

    expect(afterGamma).toEqual({
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["gamma", "beta", "alpha"],
      groups: [],
    });

    const revisited = visitWorkspaceSession(afterGamma, "alpha");
    expect(revisited).toEqual({
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["alpha", "gamma", "beta"],
      groups: [],
    });
    expect(visitWorkspaceSession(revisited, "alpha")).toBe(revisited);
  });

  it("inserts a copied session beside its source and preserves its tab group", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta"],
      recentSessions: ["delta", "beta"],
      groups: [{
        id: "work",
        name: "Work",
        color: "cyan",
        collapsed: true,
        tabs: ["beta", "gamma"],
      }],
    };

    const copied = insertWorkspaceSessionAfter(workspace, "beta", "beta_1");

    expect(copied).toEqual({
      ...workspace,
      openSessions: ["alpha", "beta", "beta_1", "gamma", "delta"],
      groups: [{ ...workspace.groups[0], tabs: ["beta", "beta_1", "gamma"] }],
    });
    expect(insertWorkspaceSessionAfter(copied, "beta", "beta_1")).toBe(copied);
    expect(insertWorkspaceSessionAfter(workspace, "missing", "new").openSessions).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "new",
    ]);
  });

  it("keeps only the 30 most recent visits while retaining every open tab", () => {
    let workspace: SessionWorkspaceState = {
      openSessions: [],
      recentSessions: [],
      groups: [],
    };

    for (let index = 0; index < 32; index += 1) {
      workspace = visitWorkspaceSession(workspace, `session-${index}`);
    }

    expect(workspace.openSessions).toHaveLength(32);
    expect(workspace.recentSessions).toHaveLength(30);
    expect(workspace.recentSessions.slice(0, 2)).toEqual(["session-31", "session-30"]);
    expect(workspace.recentSessions).not.toContain("session-0");
    expect(workspace.recentSessions).not.toContain("session-1");
  });

  it("closes and reopens tabs without discarding their visit trail", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta"],
      recentSessions: ["beta", "alpha", "ended"],
      groups: [],
    };

    const closed = closeWorkspaceSession(workspace, "alpha");
    expect(closed).toEqual({
      openSessions: ["beta"],
      recentSessions: ["beta", "alpha", "ended"],
      groups: [],
    });
    expect(closeWorkspaceSession(closed, "missing")).toBe(closed);

    expect(visitWorkspaceSession(closed, "alpha")).toEqual({
      openSessions: ["beta", "alpha"],
      recentSessions: ["alpha", "beta", "ended"],
      groups: [],
    });
  });

  it("removes a forgotten session from open tabs, groups, and recents", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "forgotten", "beta"],
      recentSessions: ["forgotten", "closed", "alpha"],
      groups: [{
        id: "work",
        name: "Work",
        color: "red",
        collapsed: false,
        tabs: ["alpha", "forgotten"],
      }],
    };

    expect(removeWorkspaceSession(workspace, "forgotten")).toEqual({
      openSessions: ["alpha", "beta"],
      recentSessions: ["closed", "alpha"],
      groups: [{
        id: "work",
        name: "Work",
        color: "red",
        collapsed: false,
        tabs: ["alpha"],
      }],
    });
  });

  it("moves an open tab to an exact target index without changing visit history", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta"],
      recentSessions: ["gamma", "closed", "beta", "alpha"],
      groups: [],
    };

    const movedLeft = moveWorkspaceSession(workspace, "gamma", 0);
    expect(movedLeft).toEqual({
      openSessions: ["gamma", "alpha", "beta", "delta"],
      recentSessions: ["gamma", "closed", "beta", "alpha"],
      groups: [],
    });
    expect(movedLeft).not.toBe(workspace);
    expect(movedLeft.openSessions).not.toBe(workspace.openSessions);
    expect(movedLeft.recentSessions).toBe(workspace.recentSessions);
    expect(workspace.openSessions).toEqual(["alpha", "beta", "gamma", "delta"]);

    expect(moveWorkspaceSession(workspace, "beta", 3)).toEqual({
      openSessions: ["alpha", "gamma", "delta", "beta"],
      recentSessions: workspace.recentSessions,
      groups: [],
    });
  });

  it("clamps out-of-range target indices to the first and last tab", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["beta", "ended", "alpha"],
      groups: [],
    };

    expect(moveWorkspaceSession(workspace, "gamma", -100).openSessions).toEqual([
      "gamma",
      "alpha",
      "beta",
    ]);
    expect(moveWorkspaceSession(workspace, "alpha", 100).openSessions).toEqual([
      "beta",
      "gamma",
      "alpha",
    ]);
  });

  it("returns the original workspace for missing tabs, no-ops, and invalid indices", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["gamma", "beta", "alpha", "closed"],
      groups: [],
    };

    expect(moveWorkspaceSession(workspace, "missing", 0)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "beta", 1)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "alpha", -1)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "gamma", 99)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "beta", 1.5)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "beta", Number.NaN)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "beta", Number.POSITIVE_INFINITY)).toBe(workspace);
  });

  it("moves multiple selected tabs as one stable block", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta", "epsilon"],
      recentSessions: ["delta", "beta", "alpha"],
      groups: [],
    };

    expect(moveWorkspaceSessions(workspace, ["beta", "delta"], 3)).toEqual({
      openSessions: ["alpha", "gamma", "epsilon", "beta", "delta"],
      recentSessions: workspace.recentSessions,
      groups: [],
    });
    expect(moveWorkspaceSessions(workspace, ["delta", "beta"], 0).openSessions).toEqual([
      "beta",
      "delta",
      "alpha",
      "gamma",
      "epsilon",
    ]);
    expect(moveWorkspaceSessions(workspace, ["missing"], 0)).toBe(workspace);
    expect(moveWorkspaceSessions(workspace, ["beta"], 1)).toBe(workspace);
    expect(moveWorkspaceSessions(workspace, ["beta"], Number.NaN)).toBe(workspace);
  });

  it("moves only selected group members and never splits an unselected group", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"],
      recentSessions: [],
      groups: [
        {
          id: "workers",
          name: "Workers",
          color: "green",
          collapsed: false,
          tabs: ["beta", "gamma"],
        },
        {
          id: "review",
          name: "Review",
          color: "orange",
          collapsed: false,
          tabs: ["delta", "epsilon"],
        },
      ],
    };

    const movedGroupAndTab = moveWorkspaceSessions(workspace, ["gamma", "zeta"], 0);
    expect(movedGroupAndTab.openSessions).toEqual([
      "gamma",
      "zeta",
      "alpha",
      "beta",
      "delta",
      "epsilon",
    ]);
    expect(movedGroupAndTab.groups.map((group) => group.tabs)).toEqual([
      ["beta"],
      ["delta", "epsilon"],
    ]);
    expect(movedGroupAndTab.groups[0]).toEqual({ ...workspace.groups[0], tabs: ["beta"] });

    const wholeGroupAndTab = moveWorkspaceSessions(workspace, ["beta", "gamma", "zeta"], 0);
    expect(wholeGroupAndTab.openSessions).toEqual(["beta", "gamma", "zeta", "alpha", "delta", "epsilon"]);
    expect(wholeGroupAndTab.groups).toEqual(workspace.groups);

    const snappedAfterReview = moveWorkspaceSessions(workspace, ["alpha"], 3);
    expect(snappedAfterReview.openSessions).toEqual([
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "alpha",
      "zeta",
    ]);
    expect(snappedAfterReview.groups).toEqual(workspace.groups);
  });

  it.each([
    { target: 0, tabs: ["beta", "delta", "head", "alpha", "gamma", "tail"], members: ["alpha", "gamma"] },
    { target: 1, tabs: ["head", "beta", "delta", "alpha", "gamma", "tail"], members: ["beta", "delta", "alpha", "gamma"] },
    { target: 2, tabs: ["head", "alpha", "beta", "delta", "gamma", "tail"], members: ["alpha", "beta", "delta", "gamma"] },
    { target: 3, tabs: ["head", "alpha", "gamma", "beta", "delta", "tail"], members: ["alpha", "gamma", "beta", "delta"] },
    { target: 4, tabs: ["head", "alpha", "gamma", "tail", "beta", "delta"], members: ["alpha", "gamma"] },
  ])("preserves group membership when a partial selection moves within its group, target $target", ({ target, tabs, members }) => {
    const group: WorkspaceTabGroup = {
      id: "workers", name: "Workers", color: "cyan", collapsed: false,
      tabs: ["alpha", "beta", "gamma", "delta"],
    };
    const workspace: SessionWorkspaceState = {
      openSessions: ["head", ...group.tabs, "tail"], recentSessions: ["beta", "head"], groups: [group],
    };
    const moved = moveWorkspaceSessions(workspace, ["delta", "beta"], target);
    expect(moved.openSessions).toEqual(tabs);
    expect(moved.groups).toEqual([{ ...group, tabs: members }]);
    expect(moved.recentSessions).toBe(workspace.recentSessions);
  });

  it("selects a nested branch without including unrelated members of its group", () => {
    const group: WorkspaceTabGroup = {
      id: "workers", name: "Workers", color: "blue", collapsed: false,
      tabs: ["parent", "child", "grandchild", "sibling"],
    };
    const workspace: SessionWorkspaceState = {
      openSessions: ["outside", ...group.tabs], recentSessions: [], groups: [group],
      parents: { child: "parent", grandchild: "child" },
    };
    const moved = moveWorkspaceSessions(workspace, ["parent"], 0);
    expect(moved.openSessions).toEqual(["parent", "child", "grandchild", "outside", "sibling"]);
    expect(moved.groups).toEqual([{ ...group, tabs: ["sibling"] }]);
    expect(moved.parents).toEqual(workspace.parents);
  });

  it("stable-sorts non-working tabs before working tabs without changing visit history", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["working-a", "idle-a", "working-b", "idle-b"],
      recentSessions: ["working-b", "idle-a", "closed"],
      groups: [],
    };

    const sorted = stableSortWorkspaceSessionsByWorkingState(
      workspace,
      new Set(["working-a", "working-b"]),
    );

    expect(sorted.openSessions).toEqual([
      "idle-a",
      "idle-b",
      "working-a",
      "working-b",
    ]);
    expect(sorted.recentSessions).toBe(workspace.recentSessions);
    expect(stableSortWorkspaceSessionsByWorkingState(
      sorted,
      new Set(["working-a", "working-b"]),
    )).toBe(sorted);
  });

  it("keeps tab groups atomic while stable-sorting their blocks and members", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: [
        "working-a",
        "group-working",
        "group-idle",
        "idle-a",
        "idle-group",
        "working-b",
      ],
      recentSessions: ["group-working"],
      groups: [
        {
          id: "mixed",
          name: "Mixed",
          color: "cyan",
          collapsed: false,
          tabs: ["group-working", "group-idle"],
        },
        {
          id: "idle",
          name: "Idle",
          color: "gray",
          collapsed: true,
          tabs: ["idle-group"],
        },
      ],
    };

    const sorted = stableSortWorkspaceSessionsByWorkingState(
      workspace,
      new Set(["working-a", "group-working", "working-b"]),
    );

    expect(sorted.openSessions).toEqual([
      "idle-a",
      "idle-group",
      "working-a",
      "group-idle",
      "group-working",
      "working-b",
    ]);
    expect(sorted.groups.map((group) => group.id)).toEqual(["idle", "mixed"]);
    expect(sorted.groups[1].tabs).toEqual(["group-idle", "group-working"]);
    expect(sorted.groups[0].collapsed).toBe(true);
  });

  it("renames a real session everywhere without changing tab or visit order", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "old/name", "omega"],
      recentSessions: ["omega", "old/name", "alpha"],
      groups: [],
    };

    expect(renameWorkspaceSession(workspace, "old/name", "new name")).toEqual({
      openSessions: ["alpha", "new name", "omega"],
      recentSessions: ["omega", "new name", "alpha"],
      groups: [],
    });
    expect(renameWorkspaceSession(workspace, "missing", "new name")).toBe(workspace);
    expect(renameWorkspaceSession(workspace, "old/name", "old/name")).toBe(workspace);
  });

  it("deduplicates a defensive rename collision while preserving first position", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "old", "new", "omega"],
      recentSessions: ["new", "old", "alpha"],
      groups: [],
    };

    expect(renameWorkspaceSession(workspace, "old", "new")).toEqual({
      openSessions: ["alpha", "new", "omega"],
      recentSessions: ["new", "alpha"],
      groups: [],
    });
  });

  it("clears only closed history and returns the same state when no cleanup is needed", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta"],
      recentSessions: ["ended", "beta", "alpha", "older"],
      groups: [],
    };

    const cleared = clearClosedWorkspaceHistory(workspace);
    expect(cleared).toEqual({
      openSessions: ["alpha", "beta"],
      recentSessions: ["beta", "alpha"],
      groups: [],
    });
    expect(clearClosedWorkspaceHistory(cleared)).toBe(cleared);
  });

  it("chooses the adjacent tab after a close and handles missing fallbacks", () => {
    const open = ["alpha", "beta", "gamma"];

    expect(sessionAfterClose(open, "alpha")).toBe("beta");
    expect(sessionAfterClose(open, "beta")).toBe("gamma");
    expect(sessionAfterClose(open, "gamma")).toBe("beta");
    expect(sessionAfterClose(["alpha"], "alpha")).toBeNull();
    expect(sessionAfterClose(open, "missing")).toBeNull();
  });

  it("creates a contiguous group and moves selected tabs out of earlier groups", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta", "epsilon"],
      recentSessions: ["epsilon", "alpha"],
      groups: [{
        id: "old",
        name: "Old",
        color: "gray",
        collapsed: false,
        tabs: ["gamma", "delta"],
      }],
    };

    const grouped = setWorkspaceTabGroup(workspace, {
      id: "build",
      name: "  Build  ",
      color: "cyan",
      collapsed: false,
      tabs: ["delta", "beta"],
    });

    expect(grouped.openSessions).toEqual([
      "alpha",
      "beta",
      "delta",
      "gamma",
      "epsilon",
    ]);
    expect(grouped.groups).toEqual([
      {
        id: "build",
        name: "Build",
        color: "cyan",
        collapsed: false,
        tabs: ["beta", "delta"],
      },
      {
        id: "old",
        name: "Old",
        color: "gray",
        collapsed: false,
        tabs: ["gamma"],
      },
    ]);
    expect(grouped.recentSessions).toBe(workspace.recentSessions);
  });

  it("adds a partial selection to an existing group and preserves unselected members and destination metadata", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta", "gap", "target", "new-member"],
      recentSessions: ["alpha"],
      groups: [
        { id: "source", name: "Source", color: "cyan", collapsed: false, tabs: ["alpha", "beta", "gamma", "delta"] },
        { id: "target", name: "Renamed target", color: "purple", collapsed: true, tabs: ["target", "new-member"] },
      ],
    };
    const result = addWorkspaceTabsToGroup(workspace, ["gamma", "alpha", "missing", "alpha", "target"], "target");
    expect(result.openSessions).toEqual(["beta", "delta", "gap", "alpha", "gamma", "target", "new-member"]);
    expect(result.groups).toEqual([
      { ...workspace.groups[0], tabs: ["beta", "delta"] },
      { ...workspace.groups[1], tabs: ["alpha", "gamma", "target", "new-member"] },
    ]);
    expect(result.recentSessions).toBe(workspace.recentSessions);
    expect(addWorkspaceTabsToGroup(result, ["alpha", "gamma"], "target")).toBe(result);
    expect(addWorkspaceTabsToGroup(workspace, ["alpha"], "deleted-group")).toBe(workspace);
    expect(addWorkspaceTabsToGroup(workspace, ["missing"], "target")).toBe(workspace);
  });

  it("places a reused session tab in the selected group without duplicating it", () => {
    const group: WorkspaceTabGroup = {
      id: "review", name: "Review", color: "cyan", collapsed: true, tabs: ["alpha"],
    };
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "gap", "returned"],
      recentSessions: ["returned", "alpha"],
      groups: [group],
    };
    const result = appendWorkspaceSession(workspace, "returned", group.id);
    expect(result.openSessions).toEqual(["alpha", "returned", "gap"]);
    expect(result.groups).toEqual([{ ...group, tabs: ["alpha", "returned"] }]);
    expect(appendWorkspaceSession(result, "returned", group.id)).toBe(result);
  });

  it("does not split the remaining members when regrouping a middle tab", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta"],
      recentSessions: ["beta"],
      groups: [{
        id: "old",
        name: "Old",
        color: "gray",
        collapsed: false,
        tabs: ["alpha", "beta", "gamma"],
      }],
    };

    expect(setWorkspaceTabGroup(workspace, {
      id: "new",
      name: "New",
      color: "blue",
      collapsed: false,
      tabs: ["beta", "delta"],
    })).toEqual({
      openSessions: ["alpha", "gamma", "beta", "delta"],
      recentSessions: ["beta"],
      groups: [
        {
          id: "old",
          name: "Old",
          color: "gray",
          collapsed: false,
          tabs: ["alpha", "gamma"],
        },
        {
          id: "new",
          name: "New",
          color: "blue",
          collapsed: false,
          tabs: ["beta", "delta"],
        },
      ],
    });
  });

  it("treats groups as atomic blocks during individual tab moves", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta"],
      recentSessions: ["alpha"],
      groups: [{
        id: "pair",
        name: "Pair",
        color: "blue",
        collapsed: false,
        tabs: ["beta", "gamma"],
      }],
    };

    const movedAcross = moveWorkspaceSession(workspace, "alpha", 1);
    expect(movedAcross.openSessions).toEqual(["beta", "gamma", "alpha", "delta"]);
    expect(movedAcross.groups[0].tabs).toEqual(["beta", "gamma"]);
    expect(moveWorkspaceSession(workspace, "beta", 0)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "beta", 2).openSessions).toEqual([
      "alpha",
      "gamma",
      "beta",
      "delta",
    ]);
  });

  it("moves a whole group across adjacent tabs and groups", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma", "delta", "epsilon"],
      recentSessions: [],
      groups: [
        {
          id: "first",
          name: "First",
          color: "green",
          collapsed: false,
          tabs: ["beta", "gamma"],
        },
        {
          id: "second",
          name: "Second",
          color: "orange",
          collapsed: false,
          tabs: ["delta", "epsilon"],
        },
      ],
    };

    const moved = moveWorkspaceTabGroup(workspace, "second", -1);
    expect(moved.openSessions).toEqual(["alpha", "delta", "epsilon", "beta", "gamma"]);
    expect(moved.groups.map((group) => group.id)).toEqual(["second", "first"]);
    expect(moveWorkspaceTabGroup(moved, "second", -1).openSessions).toEqual([
      "delta",
      "epsilon",
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("persists collapse state, expands on visit, and removes group metadata only", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "beta", "gamma"],
      recentSessions: ["alpha"],
      groups: [{
        id: "work",
        name: "Work",
        color: "purple",
        collapsed: false,
        tabs: ["beta", "gamma"],
      }],
    };

    const collapsed = setWorkspaceTabGroupCollapsed(workspace, "work", true);
    expect(collapsed.groups[0].collapsed).toBe(true);
    expect(visitWorkspaceSession(collapsed, "beta").groups[0].collapsed).toBe(false);
    expect(removeWorkspaceTabGroup(collapsed, "work")).toEqual({
      ...workspace,
      groups: [],
    });
  });

  it("keeps group membership valid when tabs close or native sessions rename", () => {
    const workspace: SessionWorkspaceState = {
      openSessions: ["alpha", "old", "gamma"],
      recentSessions: ["old", "alpha"],
      groups: [{
        id: "work",
        name: "Work",
        color: "red",
        collapsed: false,
        tabs: ["old", "gamma"],
      }],
    };

    const renamed = renameWorkspaceSession(workspace, "old", "new");
    expect(renamed.groups[0].tabs).toEqual(["new", "gamma"]);
    const oneLeft = closeWorkspaceSession(renamed, "new");
    expect(oneLeft.groups[0].tabs).toEqual(["gamma"]);
    expect(closeWorkspaceSession(oneLeft, "gamma").groups).toEqual([]);
  });

  it("lets a renamed source win group membership in inverse-order collisions", () => {
    const renamed = renameWorkspaceSession({
      openSessions: ["new", "middle", "old", "friend"],
      recentSessions: ["old", "new"],
      groups: [
        {
          id: "stale",
          name: "Stale target",
          color: "gray",
          collapsed: false,
          tabs: ["new"],
        },
        {
          id: "source",
          name: "Live source",
          color: "green",
          collapsed: true,
          tabs: ["old", "friend"],
        },
      ],
    }, "old", "new");

    expect(renamed.openSessions).toEqual(["middle", "new", "friend"]);
    expect(renamed.groups).toEqual([{
      id: "source",
      name: "Live source",
      color: "green",
      collapsed: true,
      tabs: ["new", "friend"],
    }]);
  });
});

describe("nested workspace sessions", () => {
  const workspace: SessionWorkspaceState = {
    openSessions: ["parent", "child", "grandchild", "sibling", "other", "other-child"],
    recentSessions: ["child", "parent"],
    groups: [],
    parents: { child: "parent", grandchild: "child", sibling: "parent", "other-child": "other" },
  };

  it("attaches an existing branch and promotes it without changing its children or recents", () => {
    const nested = reparentWorkspaceSession(workspace, "child", "other");
    expect(nested.openSessions).toEqual(["parent", "sibling", "other", "other-child", "child", "grandchild"]);
    expect(nested.parents).toEqual({ ...workspace.parents, child: "other" });
    expect(nested.recentSessions).toBe(workspace.recentSessions);
    const promoted = reparentWorkspaceSession(workspace, "child", null);
    expect(promoted.openSessions).toEqual(["parent", "sibling", "child", "grandchild", "other", "other-child"]);
    expect(promoted.parents).toEqual({ grandchild: "child", sibling: "parent", "other-child": "other" });
    const upOne = reparentWorkspaceSession(workspace, "grandchild", "parent");
    expect(upOne.openSessions).toEqual(workspace.openSessions);
    expect(upOne.parents?.grandchild).toBe("parent");
  });

  it("adopts a new parent's tab group and keeps the whole branch visible", () => {
    const grouped = { ...workspace, groups: [
      { id: "first", name: "First", color: "cyan" as const, collapsed: false, tabs: workspace.openSessions.slice(0, 4) },
      { id: "second", name: "Second", color: "blue" as const, collapsed: true, tabs: workspace.openSessions.slice(4) },
    ] };
    const nested = reparentWorkspaceSession(grouped, "child", "other-child");
    expect(nested.groups.map((group) => group.tabs)).toEqual([
      ["parent", "sibling"], ["other", "other-child", "child", "grandchild"],
    ]);
    expect(nested.groups[1].collapsed).toBe(false);
    expect(previousWorkspaceSibling(grouped, "other")).toBeNull();
    expect(previousWorkspaceSibling(grouped, "sibling")).toBe("child");
    expect(previousWorkspaceSibling(grouped, "grandchild")).toBeNull();
  });

  it.each([
    ["child", "child"], ["child", "grandchild"], ["parent", "grandchild"],
    ["unknown", "parent"], ["child", "missing"], ["child", "parent"], ["parent", null],
  ])("ignores invalid or unchanged placement of %s under %s", (name, parent) => {
    expect(reparentWorkspaceSession(workspace, name!, parent)).toBe(workspace);
  });

  it("allows prototype-like session names when attaching and flattening", () => {
    const state = { openSessions: ["__proto__", "constructor"], recentSessions: [], groups: [] };
    const nested = reparentWorkspaceSession(state, "__proto__", "constructor");
    expect(nested.parents).toEqual({ ["__proto__"]: "constructor" });
    expect(reparentWorkspaceSession(nested, "__proto__", null).parents).toBeUndefined();
  });

  it("round-trips hierarchy in links, preserves it during tab updates, and clears isolated links", () => {
    const search = searchWithWorkspaceState("?flag&raw=%2f", workspace.openSessions, [], workspace.parents);
    expect(workspaceParentsFromSearch(search, workspace.openSessions)).toEqual(workspace.parents);
    expect(workspaceParentsFromSearch(searchWithWorkspaceTabs(search, workspace.openSessions), workspace.openSessions))
      .toEqual(workspace.parents);
    expect(searchWithoutWorkspaceTabs(search)).toBe("?flag&raw=%2f");
    expect(isolatedWorkspaceSearch(search, workspace.openSessions)).not.toContain("tab-parent");
    expect(workspaceParentsFromSearch("?tab-parent=%7Bbroken", workspace.openSessions)).toEqual({});
  });

  it("rejects cycles and malformed parents, and promotes through missing ancestors", () => {
    expect(normalizeWorkspaceParents({
      child: "missing", missing: "parent", self: "self", cycleA: "cycleB", cycleB: "cycleA",
      invalid: 42, stranger: "parent", orphan: "absent",
    }, ["parent", "child", "self", "cycleA", "cycleB", "invalid", "orphan"])).toEqual({ child: "parent" });
    expect(normalizeWorkspaceParents([], workspace.openSessions)).toEqual({});
    expect(workspaceSessionDepth("grandchild", workspace.parents)).toBe(2);
    expect(workspaceSessionDepth("parent", workspace.parents)).toBe(0);
    expect(sameWorkspaceParents({}, undefined)).toBe(true);
    expect(sameWorkspaceParents({ child: "parent" }, { child: "other" })).toBe(false);
  });

  it("supports session names that coincide with object prototype keys", () => {
    const parents = JSON.parse('{"__proto__":"constructor","toString":"__proto__"}');
    expect(normalizeWorkspaceParents(parents, ["constructor", "__proto__", "toString"])).toEqual(parents);
    expect(workspaceSessionTreeOrder(["toString", "constructor", "__proto__"], parents))
      .toEqual(["constructor", "__proto__", "toString"]);
    const state: SessionWorkspaceState = { openSessions: ["constructor"], recentSessions: [], groups: [] };
    expect(insertWorkspaceSessionAfter(state, "constructor", "__proto__").parents).toBeUndefined();
    expect(insertWorkspaceSessionAfter(state, "constructor", "__proto__", "child").parents).toEqual(
      JSON.parse('{"__proto__":"constructor"}'),
    );
  });

  it("inserts sibling and child copies after the source's complete subtree", () => {
    const sibling = insertWorkspaceSessionAfter(workspace, "child", "copy");
    expect(sibling.openSessions).toEqual(["parent", "child", "grandchild", "copy", "sibling", "other", "other-child"]);
    expect(sibling.parents).toEqual({ ...workspace.parents, copy: "parent" });
    const child = insertWorkspaceSessionAfter(workspace, "child", "copy", "child");
    expect(child.openSessions).toEqual(sibling.openSessions);
    expect(child.parents).toEqual({ ...workspace.parents, copy: "child" });
    expect(insertWorkspaceSessionAfter(workspace, "parent", "root-copy").openSessions)
      .toEqual(["parent", "child", "grandchild", "sibling", "root-copy", "other", "other-child"]);
  });

  it("inherits the named group for a copied child", () => {
    const group = { id: "work", name: "Work", color: "blue" as const, collapsed: true, tabs: workspace.openSessions.slice(0, 4) };
    const copied = insertWorkspaceSessionAfter({ ...workspace, groups: [group] }, "child", "new-child", "child");
    expect(copied.groups[0].tabs).toEqual(["parent", "child", "grandchild", "new-child", "sibling"]);
    expect(copied.groups[0].collapsed).toBe(true);
    expect(copied.parents?.["new-child"]).toBe("child");
  });

  it("restores depth-first tree order and preserves ancestry during visits", () => {
    const restored = restoreWorkspaceTabs(createSessionWorkspace(), undefined,
      ["grandchild", "other", "sibling", "child", "parent", "other-child"], [], workspace.parents);
    expect(restored.openSessions).toEqual(["other", "other-child", "parent", "sibling", "child", "grandchild"]);
    expect(restored.parents).toEqual(workspace.parents);
    expect(visitWorkspaceSession(restored, "grandchild").parents).toEqual(workspace.parents);
    expect(visitWorkspaceSession(restored, "brand-new").parents).toEqual(workspace.parents);
  });

  it("closes only the chosen session and promotes surviving children one level", () => {
    const closed = closeWorkspaceSession(workspace, "child");
    expect(closed.openSessions).toEqual(["parent", "grandchild", "sibling", "other", "other-child"]);
    expect(closed.parents).toEqual({ grandchild: "parent", sibling: "parent", "other-child": "other" });
    const forgotten = removeWorkspaceSession(workspace, "parent");
    expect(forgotten.openSessions).toEqual(["child", "grandchild", "sibling", "other", "other-child"]);
    expect(forgotten.parents).toEqual({ grandchild: "child", "other-child": "other" });
    expect(forgotten.recentSessions).toEqual(["child"]);
  });

  it("renames both sides of relationships", () => {
    const renamed = renameWorkspaceSession(workspace, "child", "renamed");
    expect(renamed.parents).toEqual({ renamed: "parent", grandchild: "renamed", sibling: "parent", "other-child": "other" });
    expect(renamed.openSessions).toEqual(["parent", "renamed", "grandchild", "sibling", "other", "other-child"]);
  });

  it("promotes a stale rename destination's children before replacing it with the real source", () => {
    const renamed = renameWorkspaceSession({
      openSessions: ["p", "old", "q", "new", "child"],
      recentSessions: ["old", "new"],
      groups: [],
      parents: { old: "p", new: "q", child: "new" },
    }, "old", "new");
    expect(renamed.openSessions).toEqual(["p", "new", "q", "child"]);
    expect(renamed.parents).toEqual({ new: "p", child: "q" });

    const ancestorCollision = renameWorkspaceSession({
      openSessions: ["root", "new", "old", "child", "other"],
      recentSessions: ["old"],
      groups: [],
      parents: { new: "root", old: "new", child: "old", other: "new" },
    }, "old", "new");
    expect(ancestorCollision.openSessions).toEqual(["root", "new", "child", "other"]);
    expect(ancestorCollision.parents).toEqual({ new: "root", child: "new", other: "root" });
  });

  it("moves a root subtree atomically and reorders children only among siblings", () => {
    expect(moveWorkspaceSession(workspace, "parent", 5).openSessions)
      .toEqual(["other", "other-child", "parent", "child", "grandchild", "sibling"]);
    expect(moveWorkspaceSession(workspace, "child", 3).openSessions)
      .toEqual(["parent", "sibling", "child", "grandchild", "other", "other-child"]);
    expect(moveWorkspaceSession(workspace, "sibling", 2).openSessions)
      .toEqual(["parent", "sibling", "child", "grandchild", "other", "other-child"]);
    expect(moveWorkspaceSession(workspace, "child", 5)).toBe(workspace);
    expect(moveWorkspaceSession(workspace, "parent", 2)).toBe(workspace);
  });

  it("moves selected subtrees together without splitting an unselected tree", () => {
    const state = { ...workspace, openSessions: [...workspace.openSessions, "last"] };
    expect(moveWorkspaceSessions(state, ["parent"], 3).openSessions)
      .toEqual(["other", "other-child", "last", "parent", "child", "grandchild", "sibling"]);
    expect(moveWorkspaceSessions(state, ["last"], 2).openSessions)
      .toEqual(["last", "parent", "child", "grandchild", "sibling", "other", "other-child"]);
    expect(moveWorkspaceSessions(state, ["child"], 2).openSessions)
      .toEqual(["parent", "sibling", "child", "grandchild", "other", "other-child", "last"]);
  });

  it("sorts trees by whether any family member is working, preserving tree order", () => {
    const sorted = stableSortWorkspaceSessionsByWorkingState(workspace, new Set(["grandchild"]));
    expect(sorted.openSessions).toEqual(["other", "other-child", "parent", "child", "grandchild", "sibling"]);
    expect(sorted.parents).toEqual(workspace.parents);
    expect(stableSortWorkspaceSessionsByWorkingState(sorted, new Set(["grandchild"]))).toBe(sorted);
  });

  it("groups the whole family when selecting a child and moves groups across entire trees", () => {
    const grouped = setWorkspaceTabGroup(workspace, {
      id: "family", name: "Family", color: "cyan", collapsed: false, tabs: ["grandchild"],
    });
    expect(grouped.groups[0].tabs).toEqual(["parent", "child", "grandchild", "sibling"]);
    expect(moveWorkspaceTabGroup(grouped, "family", 1).openSessions)
      .toEqual(["other", "other-child", "parent", "child", "grandchild", "sibling"]);
    expect(moveWorkspaceTabGroup(grouped, "family", 1).parents).toEqual(workspace.parents);
    const target = { id: "target", name: "Target", color: "blue" as const, collapsed: true,
      tabs: ["other", "other-child"] };
    const joined = addWorkspaceTabsToGroup({ ...grouped, groups: [...grouped.groups, target] }, ["child"], "target");
    expect(joined.groups).toEqual([{ ...target, tabs: workspace.openSessions }]);
    expect(joined.parents).toEqual(workspace.parents);
  });

  it("round-trips a folded group move with complete trees through the existing URL format", () => {
    const group = { id: "family", name: "Family", color: "cyan" as const, collapsed: true,
      tabs: ["parent", "child", "grandchild", "sibling"] };
    const source = { ...workspace, groups: [group] };
    const moved = moveWorkspaceSessions(source, group.tabs, 2);
    expect(moved.openSessions).toEqual(["other", "other-child", ...group.tabs]);
    expect(moved.groups).toEqual([group]);
    expect(moved.parents).toEqual(source.parents);
    expect(moved.recentSessions).toEqual(source.recentSessions);
    const url = searchWithWorkspaceState("?workspace=example", moved.openSessions, moved.groups, moved.parents);
    expect(workspaceTabsFromSearch(url)).toEqual(moved.openSessions);
    expect(workspaceGroupsFromSearch(url, moved.openSessions)).toEqual(moved.groups);
    expect(workspaceParentsFromSearch(url, moved.openSessions)).toEqual(moved.parents);
    expect(savedWorkspaceIdFromSearch(url)).toBe("example");
  });

  it("keeps named groups contiguous and gives root group membership to children", () => {
    const group = { id: "work", name: "Work", color: "cyan" as const, collapsed: false, tabs: ["parent", "other"] };
    const normalized = normalizeWorkspaceHierarchy(["parent", "middle", "child", "other", "other-child"], [group], {
      child: "parent", "other-child": "other",
    });
    expect(normalized.tabs).toEqual(["parent", "child", "other", "other-child", "middle"]);
    expect(normalized.groups[0].tabs).toEqual(["parent", "child", "other", "other-child"]);
    expect(normalizeWorkspaceHierarchy(["parent", "child"], [{ ...group, tabs: ["child"] }], { child: "parent" }).groups)
      .toEqual([]);
  });
});
