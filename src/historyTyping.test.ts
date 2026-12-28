import { describe, expect, it, vi } from "vitest";
import { draftFromInput, HistoryTyping, isTmuxControlKey, typedText } from "./historyTyping";

describe("typed text and keys", () => {
  it.each([
    ["g", "g"],
    [" ", " "],
    ["日本語", "日本語"],
    ["fix\r\nthe tests\r", "fix\nthe tests\n"],
    ["\x1b[200~fix\rthe\ttests\x1b[201~", "fix\nthe\ttests"],
    ["\x1b[200~\x1b[31mred\x07\x1b[201~", "[31mred"],
    ["\r", null], ["\t", null], ["\x7f", null], ["\x1b", null], ["\x02", null],
    ["\x1b[A", null], ["\x1b[6~", null], ["\x1b[<64;10;5M", null], ["\x1bOB", null],
    ["\x1b[?1;2c", null], ["\x1b[I", null], ["\x1b]10;rgb:ff/ff/ff\x1b\\", null],
  ])("reads %j as %j", (data, text) => {
    expect(typedText(data)).toBe(text);
  });

  it("recognizes keys that start using tmux by hand", () => {
    // Prefix, search down and up, begin selection, copy, repeat, Escape.
    for (const key of ["\x02", "\x13", "\x12", "\x00", "\x1bw", "\x1b3", "\x1b", "\x03"]) {
      expect(isTmuxControlKey(key), JSON.stringify(key)).toBe(true);
    }
    // Text, editing keys, scrolling keys, and replies the terminal sends by itself.
    for (const key of ["g", "\r", "\t", "\x7f", "\x1b[A", "\x1b[5~", "\x1bOA", "\x1b[?1;2c", "\x1b[O", "\x1b[<65;1;2M"]) {
      expect(isTmuxControlKey(key), JSON.stringify(key)).toBe(false);
    }
  });

  it("edits held input as a text box would", () => {
    expect(draftFromInput(["f", "i", "z", "\x7f", "x", "\r", "\x1b[5~", "😀", "👍", "\x7f"]))
      .toEqual({ text: "fix\n😀", keys: ["\x1b[5~"] });
  });
});

describe("HistoryTyping", () => {
  type Done = (inHistory: boolean | undefined) => void;
  const setup = (stage = vi.fn((_text: string, _continuing: boolean) => true)) => {
    const requests: Array<{ action: string; done: Done }> = [];
    const send = vi.fn((_data: string) => {});
    const typing = new HistoryTyping({ request: (action, done) => requests.push({ action, done }), stage, send });
    const type = (...input: string[]) => {
      for (const data of input) if (!typing.take(data)) send(data);
    };
    const sent = () => send.mock.calls.map(([data]) => data);
    const staged = () => stage.mock.calls.map(([text]) => text);
    return { typing, type, requests, sent, staged, stage };
  };

  it("stages everything typed before the server confirms history", () => {
    const { typing, type, requests, sent, staged, stage } = setup();
    typing.setInHistory(true);
    type("f", "i", "x", " ", "i", "t");
    expect(requests.map(({ action }) => action)).toEqual(["settle"]);
    expect(staged()).toEqual([]);
    requests[0].done(true);
    expect(staged()).toEqual(["fix it"]);
    expect(sent()).toEqual([]);

    // The keyboard focus could not move, so a space now continues the text.
    type(" ");
    requests[1].done(true);
    expect(stage.mock.calls).toEqual([["fix it", false], [" ", true]]);

    // Another visit to history starts over.
    typing.setInHistory(false);
    typing.setInHistory(true);
    type("next");
    requests[2].done(true);
    expect(stage.mock.lastCall).toEqual(["next", false]);
  });

  it("sends the text on, in order, when the pane turns out to be live", () => {
    const { typing, type, requests, sent, staged } = setup();
    typing.setInHistory(true);
    type("o", "k", "\r", "\x1b[A");
    requests[0].done(false);
    expect(sent()).toEqual(["o", "k", "\r", "\x1b[A"]);
    expect(staged()).toEqual([]);
    type("next");
    expect(requests).toHaveLength(1);
    expect(sent()).toEqual(["o", "k", "\r", "\x1b[A", "next"]);
  });

  it("keeps the text when the server cannot tell", () => {
    const { typing, type, requests, sent, staged } = setup();
    typing.setInHistory(true);
    type("important");
    requests[0].done(undefined);
    expect(staged()).toEqual(["important"]);
    expect(sent()).toEqual([]);
  });

  it("returns to the live terminal when nothing can hold the text", () => {
    const { typing, type, requests, sent } = setup(vi.fn(() => false));
    typing.setInHistory(true);
    type("a");
    requests[0].done(true);
    type("b");
    expect(requests.map(({ action }) => action)).toEqual(["settle", "exit"]);
    requests[1].done(false);
    expect(sent()).toEqual(["a", "b"]);
  });

  it("leaves live typing, scrolling keys and a paging space alone", () => {
    const { typing, type, requests, sent } = setup();
    type("live");
    typing.setInHistory(true);
    type(" ", "\x1b[6~", "\x1b[?1;2c", "\r");
    expect(sent()).toEqual(["live", " ", "\x1b[6~", "\x1b[?1;2c", "\r"]);
    expect(requests).toEqual([]);
  });

  it("hands the keyboard to tmux after a control key until history is scrolled again", () => {
    const { typing, type, requests, sent } = setup();
    typing.setInHistory(true);
    type("\x13", "n", "e", "e", "d", "l", "e");
    expect(sent().join("")).toBe("\x13needle");
    expect(requests).toEqual([]);
    typing.setInHistory(true);
    type("x");
    expect(requests).toHaveLength(1);
  });

  it("passes on keys pressed while the text was held", () => {
    const { typing, type, requests, sent, staged } = setup();
    typing.setInHistory(true);
    type("h", "i", "\x1b");
    requests[0].done(true);
    expect(staged()).toEqual(["hi"]);
    expect(sent()).toEqual(["\x1b"]);
    // Escape left history, so typing is direct again.
    type("x");
    expect(sent()).toEqual(["\x1b", "x"]);
  });
});
