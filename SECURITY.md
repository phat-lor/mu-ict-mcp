# Security

## Reporting a vulnerability

Please report security problems privately through GitHub:
https://github.com/phat-lor/mu-ict-mcp/security/advisories/new

Do not open a public issue for a vulnerability, and never include your MU password, session cookies or
personal data in a report. Fixes are released for the latest version only.

## What MU ICT MCP stores, and where

Everything stays on your computer. MU ICT MCP has no server of its own and sends no telemetry.

| What | Where |
| --- | --- |
| Your MU username, where the password is kept, and which services the AI may use | `config.json` in the config folder (below) |
| Your MU password | The OS credential store (macOS Keychain, Windows Credential Manager, Linux Secret Service) under the service name `mu-ict-mcp`. Only when no credential store is available: `credentials.json` in the config folder, readable only by your user (mode 0600 in a 0700 folder; on Windows the file inherits your profile's permissions) |
| University sign-in sessions (cookies) | Memory only, for as long as the server runs. Nothing is written to disk |
| The MCP server entry and the `mu-ict` skill | Written by `mu-ict-mcp setup` into the configuration and skill folders of the AI tools you pick, and nowhere else |

The config folder is `~/Library/Preferences/mu-ict-mcp` on macOS, `%APPDATA%\mu-ict-mcp\Config` on Windows
and `$XDG_CONFIG_HOME/mu-ict-mcp` (usually `~/.config/mu-ict-mcp`) on Linux. Set `MU_ICT_CONFIG_DIR` to use
another folder. `MU_USERNAME` and `MU_PASSWORD`, when both are set, are used instead of the saved account.

The password is read only when the university sign-in page asks for it and is sent only to Mahidol
University's sign-in service. The server talks only to Mahidol University websites.

The setup page listens on `127.0.0.1` only, on a random port, and requires the random access token in the link that
`mu-ict-mcp setup` opens or prints.

To remove everything: delete the config folder and the `mu-ict-mcp` entry from your OS credential store,
then remove `mu-ict` from your AI tools.

## Dependencies

What is pinned:

- `package.json` lists every direct dependency at an exact version.
- The AI tools that setup connects launch `npx -y mu-ict-mcp@<version> serve`, the exact version you ran setup
  with. The install scripts run `mu-ict-mcp@latest`.
- The optional `mu-ict` skill install runs `npx -y skills@1.10.1`, a fixed version, and only when you tick it
  in setup.

What floats: npm does not ship a lockfile inside a published package (npm 12 ignores `npm-shrinkwrap.json`),
so the dependencies of those dependencies resolve to the newest versions their own ranges allow, at the time
npx first downloads the package. The same is true of `skills@1.10.1`'s dependencies. The package does not
bundle its dependencies either: a bundle would carry only the credential-store binary of the computer that
built it.

To install exactly the versions this repository was tested with, use the committed `package-lock.json`
instead of npx:

```sh
git clone https://github.com/phat-lor/mu-ict-mcp.git
cd mu-ict-mcp
npm ci
npm run build
node dist/cli.js setup
```

The AI tools that setup connects then launch this checkout's build. `npm audit` in the checkout reports
known advisories for the locked versions. Leave the skill unticked to avoid the `skills` download.
