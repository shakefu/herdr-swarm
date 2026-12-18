import { timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Small helpers shared across the CLI, the swarm library and the A2A code. */

/** The message of an error, or the string form of anything else thrown. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A JSON result on stdout: compact when piped (a machine reads it), indented for a person. */
export function printJson(value: unknown): void {
  const text = process.stdout.isTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  process.stdout.write(`${text}\n`);
}

/* eslint-disable no-control-regex -- control characters are what these match */
/** Any control character, a line or paragraph separator: what `printable` has work to do on. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

const BEL = 0x07;
const ESC = 0x1b;
const CSI = 0x9b;
const ST = 0x9c;

/** After ESC, what opens a string sequence: `]` OSC, `P` DCS, `X` SOS, `^` PM, `_` APC. */
function opensString(c: number): boolean {
  return c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f;
}

/** The 8-bit DCS, SOS, OSC, PM and APC. */
function isStringC1(c: number): boolean {
  return c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f);
}

/** The OSC introducer, 7-bit (`ESC ]`, `c` being ESC and `next` the `]`) or 8-bit. */
function isOsc(c: number, next: number): boolean {
  return c === 0x9d || (c === ESC && next === 0x5d);
}

/** Tab, the line breaks (C0, NEL) and the Unicode line and paragraph separators. */
function isBreak(c: number): boolean {
  return (c >= 0x09 && c <= 0x0d) || c === 0x85 || c === 0x2028 || c === 0x2029;
}

/** A C0 or C1 control or DEL. */
function isControl(c: number): boolean {
  return c < 0x20 || (c >= 0x7f && c <= 0x9f);
}

/**
 * A string sequence's body from `from`: `end` is the index after its terminator, or -1 when
 * it has none; then `stop` is where the scan stopped (an ESC that is no ST, or the end).
 * Every string sequence ends at ST (`ESC \` or 8-bit); with `bel`, an OSC's, at BEL too. In
 * a DCS, SOS, PM or APC a BEL is body.
 */
function stringEnd(text: string, from: number, bel: boolean): { end: number; stop: number } {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === ST || (bel && c === BEL)) return { end: i + 1, stop: i };
    if (c === ESC) {
      return text.charCodeAt(i + 1) === 0x5c ? { end: i + 2, stop: i } : { end: -1, stop: i };
    }
  }
  return { end: -1, stop: text.length };
}

/** A CSI's rest from `from` (parameters, intermediates, a final byte): the index after it, or -1. */
function csiEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i++;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  const c = text.charCodeAt(i);
  return c >= 0x40 && c <= 0x7e ? i + 1 : -1;
}

/** Any other escape's rest from `from` (intermediates, a final byte): the index after it, or -1. */
function escapeEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
  const c = text.charCodeAt(i);
  return c >= 0x30 && c <= 0x7e ? i + 1 : -1;
}

/**
 * Text from elsewhere (an agent record, a template, a remotes file) made safe to show as
 * one line of a table or the guide: escape sequences (CSI, OSC and the other string
 * sequences, 7- or 8-bit, through their ST, or an OSC's BEL; two-byte escapes) go whole, so no `[31m`
 * is left of them; an unterminated one loses only its introducer; every other C0 and C1
 * control and DEL goes; a run of tabs and line breaks becomes one space. Printable text,
 * Unicode included, is untouched.
 *
 * One pass, linear in the length whatever the input: no character is looked at more than
 * a few times, and a string sequence's body is scanned for its terminator at most once per
 * terminator set (OSC's, the others') however many unterminated introducers it holds.
 */
export function printable(text: string): string {
  if (!UNPRINTABLE.test(text)) return text;
  let out = "";
  let gap = false; // a run of breaks waiting to become one space
  // Bodies starting at or before these indexes have no terminator (the scan that found so
  // stopped there, and a later body before it would stop there too). One per terminator
  // set: a DCS that scanned past a BEL says nothing of a later OSC, which ends at it.
  let noOscEnd = -1;
  let noStEnd = -1;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    if ((c === ESC && opensString(next)) || isStringC1(c)) {
      const body = c === ESC ? i + 2 : i + 1;
      const osc = isOsc(c, next);
      if (body > (osc ? noOscEnd : noStEnd)) {
        const { end, stop } = stringEnd(text, body, osc);
        if (end >= 0) {
          i = end;
          continue;
        }
        if (osc) noOscEnd = stop;
        else noStEnd = stop;
      }
      i = body;
    } else if ((c === ESC && next === 0x5b) || c === CSI) {
      const rest = c === ESC ? i + 2 : i + 1;
      const end = csiEnd(text, rest);
      i = end >= 0 ? end : rest;
    } else if (c === ESC) {
      const end = escapeEnd(text, i + 1);
      i = end >= 0 ? end : i + 1;
    } else {
      if (isBreak(c)) gap = true;
      else if (!isControl(c)) {
        if (gap) out += " ";
        gap = false;
        out += text[i];
      }
      i++;
    }
  }
  return gap ? `${out} ` : out;
}

/**
 * Rows as aligned text: every column but the last padded to its widest cell, two spaces
 * between columns, no trailing spaces. Each cell is `printable` first, so no row breaks
 * or carries an escape sequence, and the widths are those of what is shown.
 */
export function formatTable(table: string[][]): string {
  const rows = table.map((row) => row.map(printable));
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** Whether `given` is the token, compared in constant time; no token given never is. */
export function tokenMatches(given: string | null, token: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The value of `--<flag>`, a positive number (`unit` says of what), or `fallback` when not given. */
export function positiveNumber(
  flag: string,
  value: string | undefined,
  fallback: number,
  unit = "",
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--${flag} must be a positive number${unit && ` of ${unit}`}, not ${value}`);
  }
  return n;
}

/** What was thrown, as an Error. */
export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** The last `maxChars` characters of `text`; the cut never halves a surrogate pair. */
export function tailChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const unit = text.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff) start++;
  return text.slice(start);
}

/**
 * `work`, or a rejection once `ms` passed without its answer. The work itself goes on:
 * what must stop then is the caller's to stop.
 */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(toError(err));
      },
    );
  });
}

/**
 * Write a file only its owner may read (mode 0600; its directory, when it is made here,
 * 0700): tokens, and records that hold a project's text. Written beside the file and
 * renamed over it, so a write cut short leaves what was there.
 */
export function writePrivateFile(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Run `update`, which reads `file` and writes it back, with no other
 * process of this tool doing the same to it meanwhile: several bridges of
 * one agent keep one record, and the second to write would undo the
 * first. The lock is a folder beside the file; one left by a holder that
 * died is taken after two seconds. After two more of waiting the update
 * runs anyway: a lost update is better than a bridge that stops.
 */
export function withFileLock<T>(file: string, update: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let heldIno: number | null = null;
  const deadline = Date.now() + 4000;
  while (heldIno === null && Date.now() < deadline) {
    try {
      mkdirSync(lock);
      heldIno = statSync(lock).ino;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 2000) {
          const stale = `${lock}.${process.pid}.${Date.now()}`;
          renameSync(lock, stale);
          rmSync(stale, { recursive: true, force: true });
        } else {
          Atomics.wait(pause, 0, 0, 5);
        }
      } catch {
        // Gone or already reclaimed between the calls: try again.
      }
    }
  }
  try {
    return update();
  } finally {
    if (heldIno !== null) {
      try {
        if (statSync(lock).ino === heldIno) rmSync(lock, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
