import { describe, expect, test } from "bun:test";
import { consoleText } from "./console";

describe("console lines", () => {
  test("values read as the console shows them, whatever they hold", () => {
    expect(consoleText("plain")).toBe("plain");
    expect(consoleText(undefined)).toBe("undefined");
    expect(consoleText({ a: 1, b: [2, "x"] })).toBe('{"a":1,"b":[2,"x"]}');
    expect(consoleText(10n)).toBe("10n");
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    expect(consoleText(loop)).toBe('{"name":"loop","self":"[circular]"}');
    const error = new Error("broken");
    expect(consoleText(error)).toContain("broken");
    expect(consoleText(function named() {})).toBe("[function named]");
  });
});
