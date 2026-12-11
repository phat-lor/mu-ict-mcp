#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio, VERSION } from "./server.ts";
import { runSetup } from "./setup/server.ts";

const USAGE = `mu-ict-mcp ${VERSION}: MCP server for MU ICT student services

Usage:
  mu-ict-mcp setup [--no-open]   Open the local setup page (account, permissions, connect your AI tools)
  mu-ict-mcp [serve]             Run the MCP server over stdio (what AI tools launch)
  mu-ict-mcp --version`;

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        "no-open": { type: "boolean" },
      },
    });
  } catch (e) {
    // A mistyped option is the user's input error: say what was wrong and how to call it, not a stack trace.
    if (!(e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS_"))) throw e;
    console.error(`${e.message}\n\n${USAGE}`);
    process.exit(2);
  }
}

const { values, positionals } = parse();

const command = positionals[0] ?? "serve";
if (values.version) {
  console.log(VERSION);
} else if (values.help) {
  console.log(USAGE);
} else if (command === "serve") {
  await serveStdio();
} else if (command === "setup") {
  await runSetup({ open: !values["no-open"] });
} else {
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  process.exitCode = 2;
}
