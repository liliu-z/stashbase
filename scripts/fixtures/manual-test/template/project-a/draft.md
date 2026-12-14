# StashBase Pre-Release Draft

This document exercises editing, Mermaid rendering, keyword search, Agent edits, and Turn Changes review.

## Background

This refactor unified file mutation locking, multi-window project switching, combined project search, and headless scheduled runs. Search marker: `alpha-keyword`.

Select this paragraph to test **Ask Agent**: please tighten these two sentences into a single crisp summary sentence.

## Architecture Sketch

```mermaid
flowchart LR
    User["User (Files / Documents / Chat)"] --> Ops["Shared File & Search Capabilities"]
    Agent["Agent (MCP / Scheduled Tasks)"] --> Ops
    Ops --> FS["Local Project Folder"]
```

## Section To Expand

- Ask the Agent to add three concise pre-release checks here.
