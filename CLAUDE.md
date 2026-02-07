# CLAUDE.md — @derivativelabs/agent-runtime

## What This Is

Platform-native agent daemon runtime. Library-first API that products wrap to manage long-running processes using launchd (macOS), systemd (Linux), or pm2 (Windows).

## Commands

```bash
bun install          # Install dependencies
bun test             # Run all tests (141 tests, 275 assertions)
bun run typecheck    # Type check (ignore pm2-wrapper.ts pre-existing error)
bun run build        # Build to dist/
```

## Architecture

```
src/
├── api.ts                 # Library API: agentStart/Stop/Status/Fleet/Logs/Uninstall
├── config.ts              # agent.config.ts loader + defineAgent()
├── index.ts               # Package exports (v2 + v1 compat)
├── agent.ts               # In-process Agent class (HTTP server + services)
├── server.ts              # HTTP server
├── lifecycle.ts           # Lock files, signal handling
├── service.ts             # Service interface
├── platform/
│   ├── interface.ts       # ProcessManager interface + shared types
│   ├── detect.ts          # Platform detection, bun path resolution
│   ├── index.ts           # Factory: getProcessManager()
│   ├── launchd.ts         # macOS LaunchdManager
│   ├── systemd.ts         # Linux SystemdManager
│   └── pm2.ts             # Windows PM2Manager (PM2_HOME isolation)
├── cli/
│   ├── index.ts           # CLI router (agent start/stop/fleet/etc.)
│   ├── util.ts            # Arg parsing, table formatting
│   └── commands/          # Individual command implementations
├── services/              # Built-in services (heartbeat, message)
├── transports/            # Communication transports (ADMP)
└── process/               # Legacy v1 PM2 wrapper (deprecated)
```

## Key Patterns

- **Library-first**: Products import `agentStart()` etc., not the CLI
- **Platform abstraction**: `ProcessManager` interface with 3 implementations
- **Validation**: Name format (alphanumeric+hyphens, max 64), port range (1024-65535), script existence
- **Namespace isolation**: `com.dundas.*` (launchd), `dundas-*` (systemd), `PM2_HOME` (pm2)
- **v1 compat**: `process/` exports still work but are deprecated

## Runtime

Uses Bun. Never Node.js.
- `bun test` not jest/vitest
- `Bun.serve()` for HTTP
- `Bun.file()` for file ops
