import { readFileSync } from "node:fs";
import type { McpCapabilities, McpServer } from "@agentclientprotocol/sdk";

import { mcpConfigFile } from "./paths.ts";

export const BUILTIN_MCP_NAME = "herdr-swarm";

interface McpConfigResult {
  servers: McpServer[];
  warnings: string[];
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// RFC 9110 field names are tokens.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Expand `${VAR}` once from `env`; values are literal, never expanded recursively.
 * `$${` escapes a literal `${`. Bare `$VAR` is left literal.
 * Any `${...}` whose content is not a valid env name, and a `${` never closed, sets `invalid: true`.
 */
export function expandEnvPlaceholders(
  text: string,
  env: NodeJS.ProcessEnv,
): { value: string; missing: string[]; invalid?: boolean } {
  const missing = new Set<string>();
  let invalid = false;
  const value = text.replace(/\$\$\{|\$\{([^}]*)\}|\$\{/g, (match, name?: string) => {
    if (match === "$${") return "${";
    if (!name || !ENV_NAME.test(name)) {
      invalid = true;
      return match;
    }
    const replacement = Object.hasOwn(env, name) ? env[name] : undefined;
    if (replacement) return replacement;
    missing.add(name);
    return match;
  });
  return invalid
    ? { value, missing: [...missing], invalid: true }
    : { value, missing: [...missing] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasControlOrWhitespace(text: string): boolean {
  if (/\s/.test(text)) return true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function pairs(value: unknown, field: "env" | "headers"): { name: string; value: string }[] {
  if (value === undefined) return [];
  const entries = isRecord(value)
    ? Object.entries(value).map(([name, value]) => ({ name, value }))
    : value;
  if (!Array.isArray(entries)) throw new Error(`${field} must be an object or name/value array`);
  return entries.map((entry: unknown) => {
    if (!isRecord(entry) || !nonempty(entry.name) || typeof entry.value !== "string") {
      throw new Error(`${field} must contain nonempty names and string values`);
    }
    if (hasControlOrWhitespace(entry.name)) {
      throw new Error(`${field} names must not contain whitespace or control characters`);
    }
    if (field === "headers" && !HEADER_NAME.test(entry.name)) {
      throw new Error("headers names must be HTTP tokens");
    }
    if (field === "env" && entry.name.includes("=")) {
      throw new Error("env names must not contain =");
    }
    return { name: entry.name, value: entry.value };
  });
}

function serverOf(
  entry: Record<string, unknown>,
  name: string,
  env: NodeJS.ProcessEnv,
  capabilities: McpCapabilities | null | undefined,
): McpServer {
  const missing = new Set<string>();
  let invalidPlaceholder = false;
  const expand = (text: string): string => {
    const result = expandEnvPlaceholders(text, env);
    if (result.invalid) invalidPlaceholder = true;
    for (const variable of result.missing) missing.add(variable);
    return result.value;
  };
  // Values are checked after expansion; the errors never quote them.
  const expandPairs = (value: unknown, field: "env" | "headers") =>
    pairs(value, field).map(({ name, value }) => {
      const expanded = expand(value);
      if (field === "headers" && /[\r\n\0]/.test(expanded)) {
        throw new Error("headers values must not contain line breaks or NUL");
      }
      if (field === "env" && expanded.includes("\0")) {
        throw new Error("env values must not contain NUL");
      }
      return { name, value: expanded };
    });
  let server: McpServer;
  const type = entry.type === undefined ? "stdio" : entry.type;
  if (type === "stdio") {
    if (!nonempty(entry.command)) throw new Error("command must be a nonempty string");
    const args = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string")) {
      throw new Error("args must be an array of strings");
    }
    server = { name, command: entry.command, args, env: expandPairs(entry.env, "env") };
  } else if (type === "http" || type === "sse") {
    if (!capabilities?.[type]) throw new Error(`agent does not support ${type} MCP servers`);
    if (!nonempty(entry.url)) throw new Error("url must be a nonempty string");
    server = { type, name, url: expand(entry.url), headers: expandPairs(entry.headers, "headers") };
  } else {
    throw new Error("type must be stdio, http or sse");
  }
  if (invalidPlaceholder) throw new Error("invalid environment placeholder");
  if (missing.size)
    throw new Error(`unset or empty environment variable(s): ${[...missing].join(", ")}`);
  if ("url" in server) {
    // Do not include URL parser errors: they can contain expanded credentials.
    let url: URL;
    try {
      url = new URL(server.url.trim());
    } catch {
      throw new Error("url must be an absolute HTTP(S) URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("url must be an absolute HTTP(S) URL");
    }
    server = { ...server, url: url.href };
  }
  return server;
}

/** Invalid entries are isolated; diagnostics never include configuration values. */
export function parseMcpConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
  capabilities?: McpCapabilities | null,
): McpConfigResult {
  const result: McpConfigResult = { servers: [], warnings: [] };
  if (!isRecord(raw) || !Array.isArray(raw.mcpServers)) {
    result.warnings.push("Extra MCP config: mcpServers must be an array");
    return result;
  }
  const names = new Set([BUILTIN_MCP_NAME]);
  for (const [index, entry] of raw.mcpServers.entries()) {
    if (!isRecord(entry) || !nonempty(entry.name)) {
      result.warnings.push(`Extra MCP entry ${index + 1}: name must be a nonempty string; skipped`);
      continue;
    }
    const label = `Extra MCP server ${JSON.stringify(entry.name)}`;
    if (names.has(entry.name)) {
      result.warnings.push(`${label}: reserved or duplicate name; skipped`);
      continue;
    }
    try {
      result.servers.push(serverOf(entry, entry.name, env, capabilities));
      names.add(entry.name);
    } catch (error) {
      // serverOf throws only fixed diagnostics and names of missing variables.
      result.warnings.push(`${label}: ${(error as Error).message}; skipped`);
    }
  }
  return result;
}

export function loadExtraMcpServers({
  file = mcpConfigFile(),
  env = process.env,
  capabilities,
}: {
  file?: string;
  env?: NodeJS.ProcessEnv;
  capabilities?: McpCapabilities | null;
} = {}): McpConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: [], warnings: [] };
    // JSON errors can quote secrets from the source; filesystem errors can quote paths.
    return {
      servers: [],
      warnings: [
        error instanceof SyntaxError
          ? "Extra MCP config: invalid JSON"
          : "Extra MCP config: cannot read file",
      ],
    };
  }
  return parseMcpConfig(raw, env, capabilities);
}
