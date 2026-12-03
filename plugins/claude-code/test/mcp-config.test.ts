// The plugin's MCP server (.mcp.json): Metaphor's remote MCP, signed in with OAuth.
//
// The plugin holds no key, so none can leak into a shell, a log or a committed file. Claude
// Code signs the person in to the server itself when it first answers 401. The server is on the
// same host capture signs in to, so one plugin reaches one Metaphor.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRODUCTION_ORIGIN } from "../src/oauth.ts";

const config = JSON.parse(readFileSync(new URL("../.mcp.json", import.meta.url), "utf8"));
const manifest = JSON.parse(
  readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"),
);

describe("the plugin's MCP server", () => {
  it("is Metaphor's remote MCP over HTTP, and nothing else", () => {
    expect(config).toEqual({
      mcpServers: { metaphor: { type: "http", url: `${PRODUCTION_ORIGIN}/mcp` } },
    });
  });

  it("holds no key, header or command, since the person signs in with OAuth", () => {
    const text = JSON.stringify(config);
    expect(text).not.toMatch(/METAPHOR_API_KEY|mk_|authorization|bearer|headers|env|command/i);
  });

  it("is in the one plugin named metaphor, which also holds capture", () => {
    expect(manifest.name).toBe("metaphor");
    expect(manifest.mcpServers).toBeUndefined();
  });
});
