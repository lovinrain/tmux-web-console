import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { publishTerminalSelection, useTerminalSelection } from "./terminalSelection";

const left = {};
const right = {};

afterEach(() => act(() => {
  publishTerminalSelection(left, "");
  publishTerminalSelection(right, "");
}));

it("follows the newest selection and returns to the other terminal's when it is cleared", () => {
  const { result } = renderHook(() => useTerminalSelection());
  expect(result.current).toBeNull();

  act(() => publishTerminalSelection(left, "from the left", "agent-one"));
  act(() => publishTerminalSelection(right, "from the right"));
  expect(result.current).toEqual({ text: "from the right" });

  act(() => publishTerminalSelection(right, ""));
  expect(result.current).toEqual({ text: "from the left", session: "agent-one" });

  // The same text is still the same selection; other text is a new one.
  const first = result.current;
  act(() => publishTerminalSelection(left, "from the left", "agent-one"));
  expect(result.current).toBe(first);
  act(() => publishTerminalSelection(left, "", "agent-one"));
  expect(result.current).toBeNull();
});
