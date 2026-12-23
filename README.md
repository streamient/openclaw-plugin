# Streamient for OpenClaw

Give an OpenClaw agent access to the decisions, notes and sources in a [Streamient](https://streamient.com) project. No extra database or runtime dependency is required.

| Install one package | What changes |
| --- | --- |
| **Streamient Memory** | Replaces the active memory provider. Supports native search, reads, health checks and optional pre-compaction saves. |
| **Streamient Companion** with Memory Core | Keeps local memory. Adds combined search for a project you explicitly share with the agent's sessions. |
| **Streamient Companion** with Knowledge | Keeps the Knowledge vault and its tools. Adds Streamient lookups without importing records. |

Both packages use the same code. OpenClaw turns off an unselected memory provider, so the companion ships with a separate manifest.

## Install from source

Use OpenClaw 2026.12.18 or later, a patched Node.js version supported by your Gateway and pnpm. Back up your configuration. Review the code and permissions before installing. These commands install local packages and do not require a registry release.

```sh
git clone https://github.com/streamient/openclaw-plugin.git streamient-openclaw
cd streamient-openclaw
pnpm test
```

**Replace memory** with the provider package. Installing a memory provider can change the Gateway's memory slot.

```sh
npm pack --ignore-scripts
openclaw plugins install --force --accept-capabilities ./streamient-openclaw-plugin-0.1.0.tgz
```

**Enhance Memory Core or keep Knowledge** with the companion package instead.

```sh
pnpm run companion
npm pack ./dist/companion --ignore-scripts
openclaw plugins install --force --accept-capabilities ./streamient-openclaw-companion-0.1.0.tgz
```

## Connect a project

1. Create a personal token under **Settings → Access Tokens** in Streamient. Use a dedicated account with only the access you need.
2. Set `STREAMIENT_ACCESS_TOKEN` in the Gateway process environment. Never put the token in a prompt or commit it.
3. Find the project ID with Streamient's `list_projects` MCP tool or [REST API](https://docs.streamient.com/api/). Replace the example ID and agent name below. Map every agent that needs access. Unmapped agents have no default project.
4. Merge one example into the Gateway configuration. Include the plugin ID in `plugins.allow` if you already use an allowlist. Restart the Gateway.

Omit `baseUrl` to use `https://app.streamient.com`. For self-hosted Streamient, add `"baseUrl": "https://your-instance.com"` inside the plugin's `config`. A blank address blocks requests. Use a server you trust with the token. Only loopback addresses can use HTTP.

### Memory provider

```json
{
  "plugins": {
    "slots": { "memory": "streamient-memory" },
    "entries": {
      "streamient-memory": {
        "enabled": true,
        "config": {
          "projects": { "main": "111111111111111111111111" },
          "writes": true
        }
      }
    }
  }
}
```

Check the provider from an authorized Gateway client.

```sh
openclaw gateway call memory.status --params '{"agentId":"main"}' --json
openclaw gateway call memory.search --params '{"version":2,"agentId":"main","query":"release decision"}' --json
```

Expect a ready provider and results from the assigned project's notes and memories. Use a returned reference with `memory.get`. Built-in memory search can remain off. The plugin leaves existing local files untouched. To undo the switch, restore the previous slot, disable this entry and restart. Saved Streamient records remain available.

### Companion

```json
{
  "plugins": {
    "entries": {
      "streamient-companion": {
        "enabled": true,
        "config": {
          "projects": { "main": "111111111111111111111111" },
          "sharedProjects": { "main": "222222222222222222222222" }
        }
      }
    }
  }
}
```

**Only configure `sharedProjects` for material safe to share with every non-sandboxed session of that agent.** Memory Core's corpus interface omits owner identity. It can expose the shared project's notes and memories to group conversations. A private project cannot also be mapped as shared.

- With Memory Core, enable `memory.search.enabled`. Ask the agent to use `memory_search` with `corpus: "all"`. For a returned `streamient/` path, use `memory_get` with `corpus: "wiki"`, OpenClaw's selector for supplementary records. In OpenClaw 2026.12.18, embedded Memory Core sessions can lack a verified owner identity. Shared search still works, but private tools and automatic recall stay off in those sessions.
- With Knowledge, keep `plugins.slots.memory` set to `knowledge`. Omit `sharedProjects`. Ask the agent to search Streamient and compare the sources with its Knowledge records. Each system retains its own data.

## Tools and permissions

Private tools require a non-sandboxed, owner-private session for the mapped agent. A missing or mismatched audience denies access. Try a fresh direct owner conversation if the tools are missing. Authorized Gateway operators with memory read access can search and read provider records. Existing MCP connections have their own permissions.

| Tool | Purpose |
| --- | --- |
| `streamient_search` | Find up to five memories, notes, saved URLs or crawled pages. |
| `streamient_get` | Read a result by `type` and `id`. Pass a match's `offset` or the previous `nextOffset` to read up to 20,000 Unicode characters at a time. |
| `streamient_links` | Follow the first 50 links from a note, memory or URL. Returns only verified notes, memories and URLs in the mapped project. |
| `streamient_remember` | Save a title and text when `writes` is enabled. |

For **long documents**, pass `nextFrom` back as `from` in the next `memory.get` call. The plugin remembers up to 64 positions in memory and checks the record's revision before resuming. It stores no document text between calls. After an edit, start again at line 1 for a consistent copy.

Each line can use up to 220,000 Unicode characters, including its newline if present. At 60 requests, the reader returns all complete lines it has collected. Use `nextFrom` to continue in `memory.get`.

If a line exceeds the limit or the reader cannot reach a complete line in 60 requests, it reports an error. For a private record, call `streamient_get` with the type, ID and character offset from the error. Follow `nextOffset` to continue. For a shared project, open the source in Streamient.

**Writes** default to off. In provider mode, enabling writes also lets OpenClaw ask the agent to save new decisions before compaction when its memory flush is enabled. The companion leaves compaction to the existing provider. A failed request surfaces an error. Check the project before retrying a timed-out write.

**Automatic recall** defaults to off. To opt in, set `autoRecall: true` inside `config` and add the following sibling of `config` in the plugin entry.

```json
{ "hooks": { "allowConversationAccess": true, "allowPromptModification": true } }
```

On eligible turns, the plugin sends up to 1,000 characters of the request to Streamient, including sensitive text you may have entered. It searches only memories and notes. It passes up to three excerpts to the model as untrusted context. If the tool is denied, the current request cannot be isolated, or the search times out after three seconds, the turn continues without recalled text.

## Development

Run `pnpm test` for the offline tests. Regenerate the companion with `pnpm run companion` after changing any packaged file. Use `pnpm dlx clawhub package validate . --openclaw-version 2026.12.18` and repeat for `./dist/companion`. Test each archive in a separate Gateway profile. Keep credentials, generated archives and Gateway state out of Git.

[OpenClaw memory SDK](https://docs.openclaw.ai/plugins/sdk-overview/memory-and-context) · [Streamient docs](https://docs.streamient.com/) · [AGPL-3.0](LICENSE)
