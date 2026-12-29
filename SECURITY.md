# Security Policy

## Supported Versions

Security fixes apply to the latest desktop release ([GitHub Releases](https://github.com/liliu-z/stashbase/releases/latest)) and the `main` branch. Please verify whether an issue still reproduces on the latest release before reporting.

## Reporting a Vulnerability

**Please do not disclose security vulnerabilities through public GitHub issues, pull requests, or public Discord channels.**

Report vulnerabilities privately using one of the following channels:

1. **GitHub Private Vulnerability Reporting (preferred):** Submit a draft security advisory at [`https://github.com/liliu-z/stashbase/security/advisories/new`](https://github.com/liliu-z/stashbase/security/advisories/new).
2. **Direct maintainer contact (fallback):** If private advisories are unavailable, email the maintainer listed in [`package.json`](package.json) (`bingwuthu@gmail.com`) with `[Security]` in the subject line.

To help triage the report quickly, please include:

- StashBase version (or commit hash) and operating system
- Affected component (Electron main/preload, local HTTP/WebSocket server, document viewers, MCP server, or agent runtime/permission boundary)
- Clear reproduction steps or a minimal proof of concept
- Potential security impact and any suggested mitigation


**Please conduct security testing using your own local installation and test projects containing non-sensitive data. Avoid accessing, modifying, or disclosing other users' data.**

## Scope

In-scope areas include:

- Electron window security boundaries, IPC exposure, external navigation, and CSP/origin rules
- Local server authorization, CORS/WebSocket origin validation, path containment, and sensitive-path protections
- Sandboxed document/HTML/SVG previews and derived-artifact handling
- MCP tool authorization and agent permission/write-guard enforcement
- Handling of credentials, tokens, and telemetry redaction (see [Usage statistics](docs/usage-statistics.md))

Out of scope:

- Vulnerabilities in third-party LLM providers or upstream agent CLIs themselves (unless triggered by StashBase's integration or boundary checks)
- Scenarios requiring pre-existing arbitrary code execution under the same local OS user outside StashBase's permission boundaries
- Denial-of-service reports without a realistic security or availability impact on normal usage

## Disclosure Process

Please allow the maintainers reasonable time to investigate, develop and test a fix, and ship a release before disclosing vulnerability details publicly.
