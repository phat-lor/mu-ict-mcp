<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/1-hero-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/1-hero-light.png" alt="MU ICT MCP: your AI, connected to your ICT Mahidol. An AI answers what is due this week and flags 33% attendance in one course." width="100%">
</picture>

# MU ICT MCP

[![npm](https://img.shields.io/npm/v/mu-ict-mcp)](https://www.npmjs.com/package/mu-ict-mcp)
[![MCP Registry](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.modelcontextprotocol.io%2Fv0%2Fservers%3Fsearch%3Dio.github.phat-lor%2Fmu-ict-mcp&query=%24.servers%5B0%5D.server.version&label=MCP%20Registry&prefix=v&color=blue)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.phat-lor/mu-ict-mcp)
[![Node](https://img.shields.io/node/v/mu-ict-mcp)](https://nodejs.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

MU ICT MCP lets your AI tool read your Mahidol ICT student accounts: timetable, grades and GPA, curriculum progress, exams, MyCourses assignments, attendance, course files, registration, invoices and more. It is an unofficial MCP server that runs on your own computer, signs in with your own account, and only reads. Ask "What's due this week, and am I at risk anywhere?" and your AI looks it up instead of guessing.

## Install

macOS or Linux:

```sh
curl -fsSL https://mu-ict-mcp.patna.win/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://mu-ict-mcp.patna.win/install.ps1 | iex
```

Anywhere with Node.js:

```sh
npx mu-ict-mcp setup
```

Needs Node.js 22.20 or newer. The install scripts check your Node version, then run `npx -y mu-ict-mcp@latest setup`.

### What setup does

Setup opens a page on `http://127.0.0.1` in your browser and walks you through five steps:

1. **Account:** your Mahidol username and password. The password goes into your system's credential store.
2. **Sign-in:** a live test against each of the 7 ICT services, one row per service. A wrong password is sent once and never retried, so your account is not locked.
3. **Permissions:** turn individual services off if you do not want your AI to read them. Under **Advanced**, two more switches (both on by default) change what your AI can read: **Let your AI call any MyCourses function** (every read-only MyCourses web-service function your account may use; off while MyCourses is off) and **Public faculty sites** (staff contacts, lecturer profiles, study plans, internships, events and website search; no sign-in).
4. **AI tools:** setup finds the AI tools installed on your computer and connects them in one click, and can install the `mu-ict` skill that teaches your AI how to use the server. Tools it cannot configure itself (LM Studio, Zed on macOS) get a snippet to paste and the file path.
5. **Done:** a summary and the restart step for each tool.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/5-setup-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/5-setup-light.png" alt="The setup page: Account, Permissions and AI tools steps, running on 127.0.0.1" width="100%">
</picture>

No browser, or set up over SSH? Press Enter at the prompt to run the same steps in the terminal, or forward the port with the `ssh -L` command setup prints and open the link on your own machine.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/6-terminal-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/6-terminal-light.png" alt="The terminal setup testing sign-in to each service" width="100%">
</picture>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/3-architecture-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/3-architecture-light.png" alt="AI tools talk to the local mu-ict server over stdio; it signs in once through Mahidol sign-in (AD FS) and reads the ICT services over HTTPS" width="100%">
</picture>

Your AI tool starts `mu-ict-mcp` on your computer over stdio. It signs in once through Mahidol's single sign-on (AD FS) and reuses that sign-in for all 7 ICT services. Instead of dozens of tools, your AI sees four:

- `mu_search` finds the operation that answers a question, from the built-in catalog and the MyCourses (Moodle) functions granted to your account and permitted by the gateway.
- `mu_describe` explains one operation: what it returns, how to read it, its input schema and its gotchas.
- `mu_call` runs a read operation and returns your data as JSON.
- `mu_status` checks the sign-in to every enabled service and reports each one's state.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/4-workflow-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/4-workflow-light.png" alt="Search, describe, call: mu_search finds mycourses.attendance, mu_describe explains the statuses, mu_call returns 33.33% present in ITLG221" width="100%">
</picture>

For "Am I missing too many classes?", the AI searches for `attendance`, reads that `–` means "not recorded yet" rather than absent, then calls `mycourses.attendance` and gets every meeting with its status, the counts and the percentage.

## What it can answer

| Ask | Operation |
|---|---|
| When and where are my classes this week? | `portal.timetable` |
| Published class schedules, registration deadlines and exam windows | `public.faculty_calendar` (selected 2/2026 rows and faculty document discovery) |
| When are exams and holidays this semester? | `portal.calendar` |
| What's due, and what's overdue but still submittable? | `mycourses.assignments` |
| Was I present or absent in ITLG221? | `mycourses.attendance` |
| Is any class cancelled or moved to a make-up session? | `mycourses.class_changes` |
| What do the slides for this week say? | `mycourses.files`, `mycourses.file_text` |
| What did my teachers announce recently? | `mycourses.announcements` |
| What are my grades and GPA? | `myprofile.grades` |
| How many credits do I have left, per category? | `myprofile.curriculum` |
| What would my GPA be with these grades? | `myprofile.gpa_what_if` |
| Have I paid this semester's invoice? | `epayment.invoices` |
| Which course evaluations are left, and until when? | `ces.pending` |
| Whom do I email about make-up exams? | `portal.staff_contacts` |

Use `mu_search` or `mu-ict://ops` to see the Moodle functions available to your account. The catalog documents write operations but refuses to execute them. `mu_describe` includes the operation schema in `output` and its MCP response schema in `structuredOutput`.

## Works with

Setup detects and connects these 26 AI tools: Antigravity, Claude Code, Claude Desktop, Cline (VS Code extension), Cline CLI, Codex (also used by the ChatGPT app), Cursor, Factory Droid, fx, Gemini CLI, GitHub Copilot CLI, Goose, Grok Build, Hermes Agent, Junie, Kilo Code, Kimi Code, Kiro CLI, Mastra Code, MCPorter, OMP (oh-my-pi), OpenCode, Pi, VS Code, Windsurf and Zed.

LM Studio works too, with a snippet setup gives you to paste.

## Privacy and safety

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/7-privacy-dark.png">
  <img src="https://raw.githubusercontent.com/phat-lor/mu-ict-mcp/main/docs/readme/7-privacy-light.png" alt="Your keychain, your computer, read-only" width="100%">
</picture>

- **Your password** is stored in your system's credential store: Keychain on macOS, Windows Credential Manager, or Secret Service on Linux. Where none exists (a headless Linux server, for example), setup tells you and saves it in `credentials.json` in the config folder, readable only by your user.
- **Your settings** live in your config folder:

  | OS | Config folder |
  |---|---|
  | macOS | `~/Library/Preferences/mu-ict-mcp` |
  | Linux | `~/.config/mu-ict-mcp` (or `$XDG_CONFIG_HOME/mu-ict-mcp`) |
  | Windows | `%APPDATA%\mu-ict-mcp\Config` |

- **Read-only.** Every write operation is refused in this release. Registration, add/drop and withdrawal are never automated.
- **Nothing is sent anywhere else.** The server talks only to Mahidol's own sites, with your own account. There is no server of ours, no account with us and no telemetry.

## Troubleshooting

- **Your AI does not see the tools:** restart it after connecting. Desktop apps such as Claude Desktop and ChatGPT need a full quit and reopen; in Hermes Agent, run `/reload mcp`; in CLI tools, start a new session.
- **Sign-in fails or a service is slow:** some VPNs block or slow down a few university hosts. Turn the VPN off and try again.
- **Something stopped working:** ask your AI to run `mu_status`. It signs in again where a session expired and reports each service.
- **Changed your password, or want different services or tools:** run setup again.

  ```sh
  npx mu-ict-mcp setup
  ```

## Development

```sh
git clone https://github.com/phat-lor/mu-ict-mcp.git
cd mu-ict-mcp
npm install
npm run build
npm test
npm run test:stdio
```

`node dist/cli.js setup` runs setup from your checkout, and the AI tools it connects launch that same build. Direct dependencies are exact versions, but npm publishes no lockfile, so `npx` resolves their dependencies fresh; `npm ci` in a checkout installs the locked versions instead. See [SECURITY.md](SECURITY.md#dependencies). The Moodle schemas in `src/moodle/functions.json` come from `sh scripts/moodle-schemas/generate.sh`, which needs Docker.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE): if you use or redistribute this, keep the credit to Pat ([patna.win](https://patna.win)).

Unofficial. Not affiliated with Mahidol University.

Made with ♥ by [Pat](https://patna.win) and Claude (99.99% of the code).


### Integration checks

After building, `npm run test:stdio` launches the compiled CLI as a child process and calls it over MCP stdio. An isolated config and synthetic upstream responses keep the test independent of personal credentials and university availability. The client checks discovery, seven fixture service states, every curated operation, representative raw Moodle responses, structured output schemas, and expected error paths. A passing run verifies the fixture scenarios only. Live university layout, permissions and session behavior still need a separate read-only check.

The HTTP mock suites in `npm test` require loopback access. The document tests use Python 3 and Poppler's `pdftotext` on PATH. CI installs both. No real credentials or academic records are used in CI.
