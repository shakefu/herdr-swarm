import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { capTail } from "../src/swarm.ts";
import {
  errorMessage,
  formatTable,
  positiveNumber,
  printable,
  tailChars,
  toError,
  tokenMatches,
  withTimeout,
  writePrivateFile,
} from "../src/util.ts";

describe("formatTable", () => {
  it("pads every column but the last and leaves no trailing spaces", () => {
    expect(
      formatTable([
        ["A", "LONGER", "C"],
        ["wide cell", "x", ""],
        ["y", "z", "the last column is never padded"],
      ]),
    ).toBe(
      [
        "A          LONGER  C",
        "wide cell  x",
        "y          z       the last column is never padded",
      ].join("\n"),
    );
    expect(formatTable([])).toBe("");
  });

  it("aligns on the cells as shown: escapes, controls and breaks out first", () => {
    const table = formatTable([
      ["NAME", "MODEL", "NOTE"],
      ["\x1b[31mred\x1b[0m", "a\nb", "\x1b]8;;https://x.test\x07link\x1b]8;;\x07"],
      ["plain", "±é", "last\r\nline"],
    ]);
    expect(table).toBe(
      ["NAME   MODEL  NOTE", "red    a b    link", "plain  ±é     last line"].join("\n"),
    );
    expect(table.split("\n")).toHaveLength(3);
    // eslint-disable-next-line no-control-regex -- checking no control character is left
    expect(table).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  });
});

describe("printable", () => {
  it("leaves printable text, Unicode included, as it is", () => {
    for (const text of [
      "",
      "plain ASCII ~!@#$%^&*()[]{}",
      "±0.10",
      "café naïve Ωμέγα",
      "模型 🚀",
    ]) {
      expect(printable(text)).toBe(text);
    }
    // Leading and inner spaces stay: `ls` indents a depth with them.
    expect(printable("  t2  a  b ")).toBe("  t2  a  b ");
  });

  it("drops CSI sequences whole: colours, cursor moves, private modes", () => {
    expect(printable("\x1b[31mred\x1b[0m")).toBe("red");
    expect(printable("\x1b[1;38;5;208mbold\x1b[m")).toBe("bold");
    expect(printable("a\x1b[2Jb\x1b[H\x1b[10;20Hc")).toBe("abc");
    expect(printable("\x1b[?25l\x1b[?2004hx")).toBe("x");
    expect(printable("\x1b[2 qx")).toBe("x");
    // The 8-bit CSI.
    expect(printable("\u009b31mred")).toBe("red");
  });

  it("drops OSC whole through BEL or ST, the other string sequences through ST", () => {
    expect(printable("a\x1b]7501;state=done:app=x\x07b")).toBe("ab");
    expect(printable("a\x1b]7501;state=done:app=x\x1b\\b")).toBe("ab");
    expect(printable("\x1b]8;;https://evil.test\x07click\x1b]8;;\x07")).toBe("click");
    expect(printable("\x1b]8;;https://evil.test\x1b\\click\x1b]8;;\x1b\\")).toBe("click");
    expect(printable("\x1b]0;title\nwith break\x07ok")).toBe("ok");
    expect(printable("a\x1bP1$r\x1b\\b\x1b_apc\x1b\\c")).toBe("abc");
    // 8-bit OSC, ended by the 8-bit ST.
    expect(printable("a\u009d0;title\u009cb")).toBe("ab");
  });

  it("ends a DCS, SOS, PM or APC at ST only: a BEL is part of its body", () => {
    for (const open of [
      "\x1bP",
      "\x1bX",
      "\x1b^",
      "\x1b_",
      "\u0090",
      "\u0098",
      "\u009e",
      "\u009f",
    ]) {
      expect(printable(`${open}foo\x07evil\x1b\\tail`)).toBe("tail");
      expect(printable(`${open}foo\x07evil\u009ctail`)).toBe("tail");
      // No ST at all: only the introducer goes, the BEL with the other controls.
      expect(printable(`${open}foo\x07evil`)).toBe("fooevil");
    }
  });

  it("ends an OSC at its BEL after an unterminated DCS that scanned past it", () => {
    expect(printable("\x1bPfoo\x1b]7501;evil\x07bar")).toBe("foobar");
    expect(printable("\u0090foo\u009d7501;evil\x07bar")).toBe("foobar");
    expect(printable("\u0090foo\x1b]7501;evil\x07bar")).toBe("foobar");
    // The DCS's scan for an ST reaches the end; each later OSC still ends at its own BEL.
    expect(printable("\u0090a\u009d7501;b\x07c".repeat(3))).toBe("acacac");
    expect(printable("\u0098a\u009d7501;b\x07c\u009fd")).toBe("acd");
  });

  it("drops two-byte escapes and a bare ESC, leaving no escape behind", () => {
    expect(printable("\x1bcreset")).toBe("reset");
    expect(printable("a\x1b7b\x1b8c")).toBe("abc");
    expect(printable("a\x1b(Bb")).toBe("ab");
    expect(printable("end\x1b")).toBe("end");
    expect(printable("a\x1b\nb")).toBe("a b");
    // An unterminated sequence loses its introducer: what is left is plain text.
    expect(printable("a\x1b[31")).toBe("a31");
    expect(printable("a\x1b]0;never ends")).toBe("a0;never ends");
  });

  it("drops C0 controls, DEL and C1 controls", () => {
    expect(printable("a\x00b\x07c\x08d\x7fe")).toBe("abcde");
    let c1 = "";
    for (let code = 0x80; code <= 0x9f; code++) if (code !== 0x85) c1 += String.fromCharCode(code);
    expect(printable(`x${c1}y`)).toBe("xy");
    let c0 = "";
    for (let code = 0; code < 0x20; code++)
      if (!"\t\n\v\f\r".includes(String.fromCharCode(code))) c0 += String.fromCharCode(code);
    expect(printable(`x${c0}y`)).toBe("xy");
  });

  it("turns each run of tabs and line breaks into one space: the text stays one line", () => {
    expect(printable("a\nb")).toBe("a b");
    expect(printable("a\r\nb")).toBe("a b");
    expect(printable("a\rb")).toBe("a b");
    expect(printable("a\tb")).toBe("a b");
    expect(printable("a\n\n\t\r\v\fb")).toBe("a b");
    expect(printable("a\n\x00\nb")).toBe("a b");
    expect(printable("a\u0085b\u2028c\u2029d")).toBe("a b c d");
    expect(printable("trailing\n")).toBe("trailing ");
  });

  it("is linear on unterminated introducers repeated 100,000 characters long", () => {
    // A regex that rescanned the rest at each unterminated introducer took seconds here.
    const cases: [string, string][] = [
      ["\u009d".repeat(100_000), ""],
      ["\u0090".repeat(100_000), ""],
      ["\u009da".repeat(50_000), "a".repeat(50_000)],
      ["\x1b]".repeat(50_000), ""],
      ["\x1b[".repeat(50_000), ""],
      ["\x1b]a\u009d".repeat(33_333), "a".repeat(33_333)],
      [`${"\u009d\u0098\u009e\u009fx".repeat(20_000)}\u009c`, ""],
      // DCS and OSC introducers mixed: each terminator set's scan runs once.
      ["\x1bP\x1b]".repeat(50_000), ""],
      ["\u0090\u009d".repeat(50_000), ""],
      ["\u009d\u0090".repeat(50_000), ""],
      ["\u0090\x07\u009d".repeat(33_333), ""],
      ["\u0090a\u009db\x07c".repeat(16_666), "ac".repeat(16_666)],
      ["\x1bPa\x1b]b\x07c".repeat(12_500), "ac".repeat(12_500)],
    ];
    for (const [text, shown] of cases) {
      const start = performance.now();
      expect(printable(text)).toBe(shown);
      expect(performance.now() - start).toBeLessThan(250);
    }
  });
});

describe("errorMessage", () => {
  it("is an error's message, or the string form of anything else", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(undefined)).toBe("undefined");
  });
});

describe("toError", () => {
  it("keeps an Error and wraps anything else", () => {
    const err = new Error("boom");
    expect(toError(err)).toBe(err);
    expect(toError("plain").message).toBe("plain");
  });
});

describe("tailChars", () => {
  it("keeps the last characters and never half of a surrogate pair", () => {
    expect(tailChars("abcdef", 9)).toBe("abcdef");
    expect(tailChars("abcdef", 2)).toBe("ef");
    expect(tailChars("ab😀cd", 3)).toBe("cd");
    expect(tailChars("ab😀cd", 4)).toBe("😀cd");
  });
});

describe("capTail", () => {
  it("keeps the tail, marked, and never half of a surrogate pair", () => {
    expect(capTail("abcdef", 6)).toBe("abcdef");
    expect(capTail("abcdef", 3)).toBe("[truncated]\ndef");
    // The cut falls between the two code units of the emoji: it goes whole.
    expect(capTail("ab😀cd", 3)).toBe("[truncated]\ncd");
    expect(capTail("ab😀cd", 4)).toBe("[truncated]\n😀cd");
  });
});

describe("withTimeout", () => {
  it("passes the answer or the failure through, and gives up after the time", async () => {
    expect(await withTimeout(Promise.resolve(7), 1000)).toBe(7);
    await expect(withTimeout(Promise.reject(new Error("boom")), 1000)).rejects.toThrow("boom");
    await expect(withTimeout(new Promise(() => undefined), 20)).rejects.toThrow(
      "no answer within 0.02 s",
    );
  });
});

describe("writePrivateFile", () => {
  it("writes mode 0600 in a directory it makes, and leaves no temp file", () => {
    const root = mkdtempSync(join(tmpdir(), "private-"));
    try {
      const file = join(root, "made", "here", "a.token");
      writePrivateFile(file, "one");
      writePrivateFile(file, "two");
      expect(readFileSync(file, "utf8")).toBe("two");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "made", "here")).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(root, "made", "here"))).toEqual(["a.token"]);
      // A write that cannot finish (the target is a directory) leaves nothing behind.
      expect(() => writePrivateFile(join(root, "made"), "x")).toThrow();
      expect(readdirSync(root)).toEqual(["made"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tokenMatches", () => {
  it("takes the token only, whole", () => {
    expect(tokenMatches("s3cret", "s3cret")).toBe(true);
    expect(tokenMatches("s3cre", "s3cret")).toBe(false);
    expect(tokenMatches("s3crex", "s3cret")).toBe(false);
    expect(tokenMatches("", "s3cret")).toBe(false);
    expect(tokenMatches(null, "s3cret")).toBe(false);
  });
});

describe("positiveNumber", () => {
  it("reads a flag's value, falls back when there is none, and refuses the rest", () => {
    expect(positiveNumber("timeout", "2.5", 600)).toBe(2.5);
    expect(positiveNumber("timeout", undefined, 600)).toBe(600);
    expect(() => positiveNumber("timeout", "0", 600)).toThrow(
      "--timeout must be a positive number, not 0",
    );
    expect(() => positiveNumber("idle-timeout", "soon", 600, "seconds")).toThrow(
      "--idle-timeout must be a positive number of seconds, not soon",
    );
  });
});
