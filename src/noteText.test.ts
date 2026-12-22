import { describe, expect, it } from "vitest";
import { appendNoteText, removeNoteText } from "./noteText";

describe("note text", () => {
  it.each([
    ["", "added"],
    ["kept", "kept\n\nadded"],
    ["kept\n", "kept\n\nadded"],
    ["kept\n\n", "kept\n\nadded"],
  ])("adds text to %j after a blank line and takes it out again", (content, expected) => {
    expect(appendNoteText(content, "added")).toBe(expected);
    expect(removeNoteText(expected, "added")).toBe(content.trimEnd());
  });

  it("takes out the last copy and keeps what was written after it", () => {
    expect(removeNoteText("added\n\nadded\nmore", "added")).toBe("added\nmore");
    expect(removeNoteText("added\n\nmore", "added")).toBe("more");
  });

  it.each(["kept\n\nchanged", "kept\n\nadded words", "re-added"])(
    "does not touch %j, where the added text was edited",
    (content) => expect(removeNoteText(content, "added")).toBeNull(),
  );
});
