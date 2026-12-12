# dsh-model-router — CLI dispatch and historical ledger

> **Canonical model calls now use DSH's official `subagent` tool and `ctx.llm` registry.** This plugin no longer exposes a second model universe by default.

## Default production surface

Only two tools are registered:

- `agent_dispatch` — run an external coding CLI (`codex`, `opencode`, `claude-code`) through the declarative agent registry.
- `model_ledger` — inspect the historical direct-dispatch/CLI ledger.

The following legacy tools are disabled by default:

- `model_dispatch`
- `model_route_plan`
- `model_catalog_manage`

## Why

The old implementation maintained a separate catalog and called `/chat/completions` directly. That produced two provider lists, two authorization paths, and two accounting semantics. Agents could not reliably know whether to use `subagent`, `model_dispatch`, or the catalog tools.

The official subagent route already provides:

- provider/model discovery through `list_subagent_models`;
- live adapter validation;
- child-agent lifecycle and cancellation;
- session-level usage accounting through DSH.

## Compatibility flags

| Flag | Default | Effect |
|---|---:|---|
| `enableModelDispatch` | `false` | Register the legacy `model_dispatch` name. When enabled it is only a wrapper around `subagents.startActivation`; it never sends HTTP directly. |
| `enableRoutePlan` | `false` | Register the old catalog-based route planner for admin use. |
| `enableCatalogManage` | `false` | Register the old catalog editor for admin use. |
| `enableLedger` | `true` | Register `model_ledger`. |
| `enableAgentDispatch` | `true` | Register `agent_dispatch`. |

## `model_dispatch` compatibility semantics

When explicitly enabled, `model_dispatch`:

1. Requires a live calling agent.
2. Resolves the official `subagents` service.
3. Starts a `spawn` child with `agentOptions.provider/model`.
4. Forwards `maxTokens`; maps `thinking=off/on` to `low/high`.
5. Rejects `temperature` instead of silently dropping it.
6. Applies the caller timeout to the child signal and bounds cleanup separately.
7. Treats ledger write failures as warnings, not as model-call failures.

`SubagentResult` does not expose token usage, so compatibility dispatches record null usage in the historical ledger.

## Data locations

- Factory catalog: `lib/data/models.json`
- User overrides: `~/.dsh/.model-router/overrides.json`
- Platform cache: `~/.dsh/.model-router/platform-cache.json`
- Historical ledger: `~/.dsh/.model-router/ledger.json`
- CLI registry factory: `lib/data/agents.json`

These files remain for historical ledger reads, optional admin tooling, and CLI registry overrides. They are not the default model-call directory.
