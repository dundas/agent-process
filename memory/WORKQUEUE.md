# Active Workqueue

> **Purpose**: Track active objectives for agent-process.
> Read at session start. Update when starting/completing objectives.

---

## Current Primary Objective

### Stability and Consumer Support
**Why**: agent-process v2.0.0 just shipped. Priority is ensuring consumers (teleportation, mech-browse, brain processes) can adopt it smoothly.
**Started**: 2026-02-08
**Status**: Monitoring

#### Key Tasks
- [ ] Verify all portfolio brains can upgrade from v1 to v2
- [ ] Document migration path from `process/` (v1) to `api.ts` (v2)
- [ ] Monitor for bug reports from consumer projects
- [ ] Address any platform-specific issues that surface in production

---

## Queued Objectives (in priority order)

### 1. Health Check Endpoint Enhancements
**Why**: Consumers need richer health data — memory usage, uptime, service status.
**Status**: Not started
**Scope**: Extend `/health` response with structured diagnostics

### 2. Log Rotation
**Why**: Long-running daemons accumulate logs. Need configurable rotation.
**Status**: Not started
**Scope**: Add `maxLogSize`, `logRetention` to config

### 3. Graceful Shutdown Protocol
**Why**: Services need time to flush state before process termination.
**Status**: Not started
**Scope**: SIGTERM → drain timeout → SIGKILL sequence

### 4. npm Publish Automation
**Why**: Manual publish is error-prone. Need CI/CD pipeline.
**Status**: Not started
**Scope**: GitHub Action for version bump + publish

---

## Parked

### Fleet Dashboard UI
**Why parked**: No consumers need a UI yet. CLI `agent fleet` is sufficient.
**Resume when**: 5+ brains running simultaneously.

### Windows Testing
**Why parked**: No Windows portfolio projects yet.
**Resume when**: A consumer needs Windows support.

---

## Completed Objectives

| Objective | Completed | Outcome |
|-----------|-----------|---------|
| v2.0.0 Platform-Native Runtime | 2026-02-07 | Library API + launchd + systemd + pm2, 141 tests |
| Project Rename to agent-process | 2026-02-07 | @derivativelabs/agent-process scope |

---

**Last Updated**: 2026-02-08
