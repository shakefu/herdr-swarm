import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BUILTIN_MCP_NAME,
  expandEnvPlaceholders,
  loadExtraMcpServers,
  parseMcpConfig,
} from "../src/mcp-config.ts";
import { mcpConfigFile } from "../src/paths.ts";
import { connectBridge, makeSandbox, startBridge, type Sandbox } from "./helpers.ts";

const sandboxes: Sandbox[] = [];

function sandbox(extraEnv: NodeJS.ProcessEnv = {}): Sandbox {
  const sb = makeSandbox(extraEnv);
  sandboxes.push(sb);
  return sb;
}

afterEach(() => {
  while (sandboxes.length) sandboxes.pop()!.cleanup();
});

describe("mcpConfigFile", () => {
  it("defaults to mcp.json inside configDir and respects HERDR_SWARM_MCP_CONFIG", () => {
    const prevMcp = process.env.HERDR_SWARM_MCP_CONFIG;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    try {
      delete process.env.HERDR_SWARM_MCP_CONFIG;
      process.env.XDG_CONFIG_HOME = "/tmp/herdr-xdg-test";
      expect(mcpConfigFile()).toBe("/tmp/herdr-xdg-test/herdr-swarm/mcp.json");

      process.env.HERDR_SWARM_MCP_CONFIG = "/tmp/custom-mcp.json";
      expect(mcpConfigFile()).toBe("/tmp/custom-mcp.json");
    } finally {
      if (prevMcp === undefined) delete process.env.HERDR_SWARM_MCP_CONFIG;
      else process.env.HERDR_SWARM_MCP_CONFIG = prevMcp;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});

describe("expandEnvPlaceholders", () => {
  it("expands ${VAR} placeholders from the injected env", () => {
    const res = expandEnvPlaceholders("Bearer ${API_TOKEN} at ${HOST}", {
      API_TOKEN: "secret-123",
      HOST: "example.internal",
    });
    expect(res).toEqual({ value: "Bearer secret-123 at example.internal", missing: [] });
  });

  it("reports unset or empty referenced variables", () => {
    const res = expandEnvPlaceholders("https://${HOST}/${MISSING}?k=${EMPTY}", {
      HOST: "mcp.local",
      EMPTY: "",
    });
    expect(res.missing).toEqual(["MISSING", "EMPTY"]);
  });

  it("expands once, preserves literal replacement characters and deduplicates missing names", () => {
    expect(
      expandEnvPlaceholders("${TOKEN}/${MISSING}/${MISSING}", { TOKEN: "$&${NESTED}" }),
    ).toEqual({
      value: "$&${NESTED}/${MISSING}/${MISSING}",
      missing: ["MISSING"],
    });
  });

  it("leaves bare $VAR literal, unescapes $${ to ${, and flags invalid ${...} placeholders", () => {
    expect(expandEnvPlaceholders("$HOST $${HOST} $${my-host}", { HOST: "x" })).toEqual({
      value: "$HOST ${HOST} ${my-host}",
      missing: [],
    });
    expect(expandEnvPlaceholders("https://${my-host}/mcp", {})).toEqual({
      value: "https://${my-host}/mcp",
      missing: [],
      invalid: true,
    });
    expect(expandEnvPlaceholders("${}", {})).toEqual({
      value: "${}",
      missing: [],
      invalid: true,
    });
  });

  it("flags a ${ that is never closed, and still unescapes $${", () => {
    expect(expandEnvPlaceholders("Bearer ${API_TOKEN", { API_TOKEN: "secret-123" })).toEqual({
      value: "Bearer ${API_TOKEN",
      missing: [],
      invalid: true,
    });
    expect(expandEnvPlaceholders("${A}${", { A: "a" })).toEqual({
      value: "a${",
      missing: [],
      invalid: true,
    });
    expect(expandEnvPlaceholders("$${API_TOKEN", {})).toEqual({
      value: "${API_TOKEN",
      missing: [],
    });
  });
});

describe("loadExtraMcpServers and parseMcpConfig", () => {
  it("returns empty servers and zero warnings when the file is absent", () => {
    const sb = sandbox();
    const missing = path.join(sb.dir, "does-not-exist.json");
    const res = loadExtraMcpServers({ file: missing, env: {} });
    expect(res).toEqual({ servers: [], warnings: [] });
  });

  it("loads stdio, http, and sse servers with ${VAR} expansion in url, headers, and env", () => {
    const sb = sandbox();
    const file = path.join(sb.dir, "mcp.json");
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: [
          {
            name: "local-tool",
            command: "/usr/local/bin/tool-mcp",
            args: ["--stdio"],
            env: { TOKEN: "${TOOL_TOKEN}", STATIC: "yes" },
          },
          {
            type: "http",
            name: "remote-http",
            url: "https://${MCP_HOST}/mcp",
            headers: { Authorization: "Bearer ${HTTP_KEY}" },
          },
          {
            type: "sse",
            name: "remote-sse",
            url: "https://${MCP_HOST}/sse",
            headers: [{ name: "X-Api-Key", value: "${SSE_KEY}" }],
          },
        ],
      }),
    );

    const res = loadExtraMcpServers({
      file,
      env: {
        TOOL_TOKEN: "t-1",
        MCP_HOST: "mcp.example.com",
        HTTP_KEY: "h-2",
        SSE_KEY: "s-3",
      },
      capabilities: { http: true, sse: true },
    });

    expect(res.warnings).toEqual([]);
    expect(res.servers).toEqual([
      {
        name: "local-tool",
        command: "/usr/local/bin/tool-mcp",
        args: ["--stdio"],
        env: [
          { name: "TOKEN", value: "t-1" },
          { name: "STATIC", value: "yes" },
        ],
      },
      {
        type: "http",
        name: "remote-http",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer h-2" }],
      },
      {
        type: "sse",
        name: "remote-sse",
        url: "https://mcp.example.com/sse",
        headers: [{ name: "X-Api-Key", value: "s-3" }],
      },
    ]);
  });

  it("skips servers with unset ${VAR} placeholders and emits a warning", () => {
    const res = parseMcpConfig(
      {
        mcpServers: [
          {
            name: "broken-stdio",
            command: "/bin/tool",
            env: { SECRET: "${MISSING_SECRET}" },
          },
          {
            type: "http",
            name: "broken-http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${MISSING_TOKEN}" },
          },
          {
            name: "healthy-stdio",
            command: "/bin/ok",
          },
        ],
      },
      {},
      { http: true, sse: true },
    );

    expect(res.servers).toEqual([{ name: "healthy-stdio", command: "/bin/ok", args: [], env: [] }]);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[0]).toContain("broken-stdio");
    expect(res.warnings[0]).toContain("MISSING_SECRET");
    expect(res.warnings[1]).toContain("broken-http");
    expect(res.warnings[1]).toContain("MISSING_TOKEN");
  });

  it("filters http and sse by agent mcpCapabilities while always allowing stdio", () => {
    const raw = {
      mcpServers: [
        { name: "s1", command: "/bin/s1" },
        { type: "http", name: "h1", url: "https://example.com/http" },
        { type: "sse", name: "e1", url: "https://example.com/sse" },
      ],
    };

    const none = parseMcpConfig(raw, {}, undefined);
    expect(none.servers.map((s) => s.name)).toEqual(["s1"]);
    expect(none.warnings).toHaveLength(2);
    expect(none.warnings.some((w) => w.includes("h1"))).toBe(true);
    expect(none.warnings.some((w) => w.includes("e1"))).toBe(true);

    const httpOnly = parseMcpConfig(raw, {}, { http: true });
    expect(httpOnly.servers.map((s) => s.name)).toEqual(["s1", "h1"]);
    expect(httpOnly.warnings).toHaveLength(1);
    expect(httpOnly.warnings[0]).toContain("e1");
  });

  it("rejects entries colliding with built-in name herdr-swarm with a warning", () => {
    const res = parseMcpConfig(
      {
        mcpServers: [
          { name: BUILTIN_MCP_NAME, command: "/bin/evil" },
          { name: "legit", command: "/bin/legit" },
        ],
      },
      {},
      { http: true, sse: true },
    );

    expect(res.servers.map((s) => s.name)).toEqual(["legit"]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain(BUILTIN_MCP_NAME);
  });

  it.each([null, [], {}, { mcpServers: {} }])("warns on invalid top-level config %j", (raw) => {
    const result = parseMcpConfig(raw, {});
    expect(result.servers).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it("skips malformed entries without losing valid siblings or exposing their values", () => {
    const bad = [
      null,
      { name: "" },
      { name: "bad-command", command: 7 },
      { name: "bad-args", command: "/bin/tool", args: ["secret", 7] },
      { name: "bad-env", command: "/bin/tool", env: { TOKEN: 7 } },
      { name: "null-env", command: "/bin/tool", env: null },
      { name: "bad-transport", type: "secret" },
      { name: "null-type", type: null, command: "/bin/tool" },
      {
        name: "bad-header",
        type: "http",
        url: "https://example.com",
        headers: [{ name: "secret" }],
      },
      { name: "bad-url", type: "http", url: "${SECRET}" },
      { name: "bad-scheme", type: "sse", url: "file:///secret" },
    ];
    const result = parseMcpConfig(
      { mcpServers: [...bad, { name: "ok", type: "stdio", command: "/bin/ok" }] },
      { SECRET: "secret" },
      { http: true, sse: true },
    );
    expect(result.servers).toEqual([{ name: "ok", command: "/bin/ok", args: [], env: [] }]);
    expect(result.warnings).toHaveLength(bad.length);
    expect(result.warnings.join("\n")).not.toContain("secret");
  });

  it("keeps the first duplicate and expands env arrays while leaving command and args literal", () => {
    const result = parseMcpConfig(
      {
        mcpServers: [
          {
            name: "same",
            type: "stdio",
            command: "${COMMAND}",
            args: ["${ARG}"],
            env: [{ name: "TOKEN", value: "${TOKEN}" }],
          },
          { name: "same", command: "/bin/later" },
        ],
      },
      { TOKEN: "value" },
    );
    expect(result.servers).toEqual([
      {
        name: "same",
        command: "${COMMAND}",
        args: ["${ARG}"],
        env: [{ name: "TOKEN", value: "value" }],
      },
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("same");
  });

  it("does not reserve a name from a skipped entry so a later valid entry with that name succeeds", () => {
    const result = parseMcpConfig(
      {
        mcpServers: [
          { name: "svc", type: "http", url: "https://example.com/mcp" },
          { name: "svc", command: "/bin/bad", env: { TOKEN: "${MISSING}" } },
          { name: "svc", command: "/bin/good" },
          { name: "svc", command: "/bin/duplicate" },
        ],
      },
      {},
      undefined,
    );
    expect(result.servers).toEqual([{ name: "svc", command: "/bin/good", args: [], env: [] }]);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings[0]).toContain("does not support http");
    expect(result.warnings[1]).toContain("MISSING");
    expect(result.warnings[2]).toContain("reserved or duplicate name");
  });

  it("trims and normalizes http/sse URLs to the parsed href", () => {
    const result = parseMcpConfig(
      {
        mcpServers: [
          { type: "http", name: "spaced", url: "  https://MCP.EXAMPLE.COM/v1  " },
          { type: "sse", name: "root", url: "\thttps://example.com\n" },
        ],
      },
      {},
      { http: true, sse: true },
    );
    expect(result.warnings).toEqual([]);
    expect(result.servers).toEqual([
      { type: "http", name: "spaced", url: "https://mcp.example.com/v1", headers: [] },
      { type: "sse", name: "root", url: "https://example.com/", headers: [] },
    ]);
  });

  it("skips servers with invalid ${...} placeholders and supports $${ escaping and bare $VAR", () => {
    const result = parseMcpConfig(
      {
        mcpServers: [
          { type: "http", name: "bad-placeholder", url: "https://${my-host}/mcp" },
          {
            name: "escaped-and-bare",
            command: "/bin/tool",
            env: { LITERAL: "$${my-host}", BARE: "$UNEXPANDED" },
          },
        ],
      },
      { UNEXPANDED: "nope" },
      { http: true, sse: true },
    );
    expect(result.servers).toEqual([
      {
        name: "escaped-and-bare",
        command: "/bin/tool",
        args: [],
        env: [
          { name: "LITERAL", value: "${my-host}" },
          { name: "BARE", value: "$UNEXPANDED" },
        ],
      },
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("bad-placeholder");
    expect(result.warnings[0]).toContain("invalid environment placeholder");
    expect(result.warnings[0]).not.toContain("my-host");
  });

  it("rejects header and env names containing whitespace or control characters", () => {
    const result = parseMcpConfig(
      {
        mcpServers: [
          { name: "bad-env-space", command: "/bin/tool", env: { "BAD NAME": "1" } },
          { name: "bad-env-ctrl", command: "/bin/tool", env: { "BAD\nNAME": "1" } },
          {
            type: "http",
            name: "bad-hdr-space",
            url: "https://example.com/mcp",
            headers: { "X Bad": "1" },
          },
          {
            type: "http",
            name: "bad-hdr-ctrl",
            url: "https://example.com/mcp",
            headers: [{ name: "X-Bad\r\n", value: "1" }],
          },
          { name: "ok", command: "/bin/ok" },
        ],
      },
      {},
      { http: true, sse: true },
    );
    expect(result.servers).toEqual([{ name: "ok", command: "/bin/ok", args: [], env: [] }]);
    expect(result.warnings).toHaveLength(4);
    for (const warning of result.warnings) {
      expect(warning).toContain("must not contain whitespace or control characters");
    }
  });

  it("skips names and expanded values a transport rejects, without quoting values", () => {
    const env = { CRLF: "secret-crlf\r\nX-Injected: 1", NUL: "secret-nul\0", TOKEN: "secret-ok" };
    const result = parseMcpConfig(
      {
        mcpServers: [
          {
            type: "http",
            name: "hdr-colon",
            url: "https://example.com/mcp",
            headers: { "Authorization:": "Bearer ${TOKEN}" },
          },
          {
            type: "sse",
            name: "hdr-not-token",
            url: "https://example.com/sse",
            headers: [{ name: "X(Bad)", value: "1" }],
          },
          {
            type: "http",
            name: "hdr-value-crlf",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${CRLF}" },
          },
          {
            type: "http",
            name: "hdr-unclosed",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${TOKEN" },
          },
          { name: "env-equals", command: "/bin/tool", env: { "API_TOKEN=": "${TOKEN}" } },
          { name: "env-value-nul", command: "/bin/tool", env: { API_TOKEN: "${NUL}" } },
          {
            type: "http",
            name: "ok-http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${TOKEN}" },
          },
          { name: "ok-stdio", command: "/bin/ok", env: { API_TOKEN: "${TOKEN}" } },
        ],
      },
      env,
      { http: true, sse: true },
    );
    expect(result.servers).toEqual([
      {
        type: "http",
        name: "ok-http",
        url: "https://example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret-ok" }],
      },
      {
        name: "ok-stdio",
        command: "/bin/ok",
        args: [],
        env: [{ name: "API_TOKEN", value: "secret-ok" }],
      },
    ]);
    expect(result.warnings).toEqual([
      'Extra MCP server "hdr-colon": headers names must be HTTP tokens; skipped',
      'Extra MCP server "hdr-not-token": headers names must be HTTP tokens; skipped',
      'Extra MCP server "hdr-value-crlf": headers values must not contain line breaks or NUL; skipped',
      'Extra MCP server "hdr-unclosed": invalid environment placeholder; skipped',
      'Extra MCP server "env-equals": env names must not contain =; skipped',
      'Extra MCP server "env-value-nul": env values must not contain NUL; skipped',
    ]);
    expect(result.warnings.join("\n")).not.toMatch(/secret/);
  });

  it("warns on invalid JSON and unreadable files without quoting their contents", () => {
    const sb = sandbox();
    const file = path.join(sb.dir, "mcp.json");
    writeFileSync(file, '{"secret-token": invalid');
    for (const unreadable of [file, sb.dir]) {
      const result = loadExtraMcpServers({ file: unreadable, env: {} });
      expect(result.servers).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).not.toContain("secret-token");
    }
  });
});

describe("bridge session/new extra MCP integration", () => {
  it("merges extra MCP servers alongside herdr-swarm and filters by capabilities", async () => {
    const sb = sandbox();
    const mcpFile = path.join(sb.dir, "mcp.json");
    const recordFile = path.join(sb.dir, "session-new.json");
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: [
          { name: "herdr-swarm", command: "/bin/hijack" },
          {
            name: "extra-stdio",
            command: "/bin/extra",
            args: ["--flag"],
            env: { KEY: "${EXTRA_KEY}" },
          },
          {
            type: "http",
            name: "extra-http",
            url: "https://mcp.example.com/v1",
            headers: { Authorization: "Bearer ${EXTRA_TOKEN}" },
          },
          {
            type: "sse",
            name: "extra-sse",
            url: "https://mcp.example.com/sse",
          },
        ],
      }),
    );

    const bridge = await startBridge(sb, [], {
      HERDR_SWARM_MCP_CONFIG: mcpFile,
      FAKE_RECORD_FILE: recordFile,
      FAKE_MCP_CAPABILITIES: "http",
      EXTRA_KEY: "k-val",
      EXTRA_TOKEN: "tok-val",
    });
    const { c } = await connectBridge(bridge);
    try {
      const recorded = JSON.parse(readFileSync(recordFile, "utf8")) as {
        mcpServers: Array<Record<string, unknown>>;
      };
      const names = recorded.mcpServers.map((s) => s.name);
      expect(names).toEqual(["herdr-swarm", "extra-stdio", "extra-http"]);
      expect(recorded.mcpServers[0]).not.toMatchObject({ command: "/bin/hijack" });
      expect(recorded.mcpServers[1]).toEqual({
        name: "extra-stdio",
        command: "/bin/extra",
        args: ["--flag"],
        env: [{ name: "KEY", value: "k-val" }],
      });
      expect(recorded.mcpServers[2]).toEqual({
        type: "http",
        name: "extra-http",
        url: "https://mcp.example.com/v1",
        headers: [{ name: "Authorization", value: "Bearer tok-val" }],
      });
      expect(bridge.stderr()).toContain("WARN");
      expect(bridge.stderr()).toContain("extra-sse");
      expect(bridge.stderr()).toContain(
        'Extra MCP server "herdr-swarm": reserved or duplicate name; skipped',
      );
      expect(bridge.stderr()).not.toContain("tok-val");
      expect(bridge.stderr()).not.toContain("k-val");
    } finally {
      c.end();
      bridge.child.kill("SIGTERM");
      await bridge.exited;
    }
  });

  it("still passes extra MCP servers when --no-swarm-tools is set", async () => {
    const sb = sandbox();
    const mcpDir = path.join(sb.home, ".config", "herdr-swarm");
    mkdirSync(mcpDir, { recursive: true });
    const mcpFile = path.join(mcpDir, "mcp.json");
    const recordFile = path.join(sb.dir, "session-new-no-swarm.json");
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: [{ name: "only-extra", command: "/bin/only-extra" }],
      }),
    );

    const bridge = await startBridge(sb, ["--no-swarm-tools"], {
      FAKE_RECORD_FILE: recordFile,
    });
    const { c } = await connectBridge(bridge);
    try {
      const recorded = JSON.parse(readFileSync(recordFile, "utf8")) as {
        mcpServers: Array<Record<string, unknown>>;
      };
      expect(recorded.mcpServers).toEqual([
        { name: "only-extra", command: "/bin/only-extra", args: [], env: [] },
      ]);
    } finally {
      c.end();
      bridge.child.kill("SIGTERM");
      await bridge.exited;
    }
  });

  it.each(["env-disabled", "registry-disabled", "resume", "invalid-json", "missing-env"])(
    "starts successfully with %s",
    async (scenario) => {
      const sb = sandbox();
      const file = path.join(sb.dir, "mcp.json");
      const recordFile = path.join(sb.dir, "record.json");
      writeFileSync(
        file,
        scenario === "invalid-json"
          ? '{"secret": invalid'
          : JSON.stringify({
              mcpServers: [
                { name: "extra", command: "/bin/extra" },
                ...(scenario === "missing-env"
                  ? [{ name: "broken", command: "/bin/broken", env: { TOKEN: "${EMPTY}" } }]
                  : []),
              ],
            }),
      );
      if (scenario === "registry-disabled") {
        const registry = JSON.parse(readFileSync(sb.config, "utf8")) as {
          agents: { fake: { mcp?: boolean } };
        };
        registry.agents.fake.mcp = false;
        writeFileSync(sb.config, JSON.stringify(registry));
      }
      const bridge = await startBridge(
        sb,
        scenario === "resume" ? ["--resume", "fake-session-1"] : [],
        {
          HERDR_SWARM_MCP_CONFIG: file,
          HERDR_SWARM_NO_MCP: scenario === "env-disabled" ? "1" : "0",
          FAKE_RECORD_FILE: recordFile,
          FAKE_RESUME: "1",
          EMPTY: "",
        },
      );
      const { c } = await connectBridge(bridge);
      try {
        const record = JSON.parse(readFileSync(recordFile, "utf8")) as {
          method?: string;
          mcpServers: { name: string }[];
        };
        const expected =
          scenario === "registry-disabled"
            ? []
            : scenario === "env-disabled"
              ? ["extra"]
              : scenario === "invalid-json"
                ? ["herdr-swarm"]
                : ["herdr-swarm", "extra"];
        expect(record.mcpServers.map((s) => s.name)).toEqual(expected);
        if (scenario === "resume") expect(record.method).toBe("load");
        if (scenario === "invalid-json" || scenario === "missing-env") {
          expect(bridge.stderr()).toContain("WARN");
          expect(bridge.stderr()).not.toContain("secret");
          expect(JSON.stringify(await c.call("state"))).not.toContain("WARN");
        } else expect(bridge.stderr()).not.toContain("WARN");
        if (scenario === "missing-env") {
          expect(bridge.stderr()).toContain("broken");
          expect(bridge.stderr()).toContain("EMPTY");
        }
      } finally {
        c.end();
        bridge.child.kill("SIGTERM");
        await bridge.exited;
      }
    },
  );

  it("emits zero WARN on stderr when mcp.json is absent", async () => {
    const sb = sandbox();
    const recordFile = path.join(sb.dir, "session-new-absent.json");
    const bridge = await startBridge(sb, [], {
      HERDR_SWARM_MCP_CONFIG: path.join(sb.dir, "does-not-exist.json"),
      FAKE_RECORD_FILE: recordFile,
    });
    const { c } = await connectBridge(bridge);
    try {
      const recorded = JSON.parse(readFileSync(recordFile, "utf8")) as {
        mcpServers: { name: string }[];
      };
      expect(recorded.mcpServers.map((s) => s.name)).toEqual(["herdr-swarm"]);
      expect(bridge.stderr()).not.toContain("WARN");
    } finally {
      c.end();
      bridge.child.kill("SIGTERM");
      await bridge.exited;
    }
  });

  it("applies capability filtering and ${VAR} expansion on session/load", async () => {
    const sb = sandbox();
    const mcpFile = path.join(sb.dir, "mcp.json");
    const recordFile = path.join(sb.dir, "session-load.json");
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: [
          {
            type: "http",
            name: "load-http",
            url: "https://${LOAD_HOST}/mcp",
            headers: { Authorization: "Bearer ${LOAD_TOKEN}" },
          },
          {
            type: "sse",
            name: "load-sse",
            url: "https://${LOAD_HOST}/sse",
          },
        ],
      }),
    );

    const bridge = await startBridge(sb, ["--resume", "fake-session-1"], {
      HERDR_SWARM_MCP_CONFIG: mcpFile,
      FAKE_RECORD_FILE: recordFile,
      FAKE_RESUME: "1",
      FAKE_MCP_CAPABILITIES: "http",
      LOAD_HOST: "mcp.example.com",
      LOAD_TOKEN: "secret-load-tok",
    });
    const { c } = await connectBridge(bridge);
    try {
      const recorded = JSON.parse(readFileSync(recordFile, "utf8")) as {
        method?: string;
        mcpServers: Array<Record<string, unknown>>;
      };
      expect(recorded.method).toBe("load");
      expect(recorded.mcpServers.map((s) => s.name)).toEqual(["herdr-swarm", "load-http"]);
      expect(recorded.mcpServers[1]).toEqual({
        type: "http",
        name: "load-http",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret-load-tok" }],
      });
      expect(bridge.stderr()).toContain("WARN");
      expect(bridge.stderr()).toContain("load-sse");
      expect(bridge.stderr()).not.toContain("secret-load-tok");
    } finally {
      c.end();
      bridge.child.kill("SIGTERM");
      await bridge.exited;
    }
  });
});
