# Mosaic

Mosaic is Akasha’s optional local repository UI. It renders the current index and render projection, shows evidence tiers and explicit coverage limits, carries selection context into chat, and projects operation progress and receipts.

```sh
akasha open .
akasha render . --no-open
```

`render` reuses an existing index and must not rescan. `open` is the convenience path that starts the service first and then reuses or creates the index. The printed URL is local and the port may vary.

## Chat

Select a file tile, a district or a table and ask about it. The chat hands the agent the card akasha already holds for the selection (or the repository brief when nothing is selected), so a question the card answers needs no tool call; such an answer ends with "From the stored card only." Every claim keeps its tier: `PROVEN`, `CANDIDATE`, `AGENT_INFERENCE` or `TYPED_UNKNOWN(reason)`.

The chat only answers questions. Its agent can call `akasha_brief`, `akasha_card`, `akasha_path`, `akasha_reach`, `akasha_ask`, `akasha_who_calls`, `akasha_abstentions` and `akasha_read`, which reads a line range, never a whole file. Previewing, executing and verifying operations happen in the operation panel, not in chat. The agent runs without your own Claude Code hooks, skills or settings. What a turn costs, and how it is measured, is in [CHAT-COST.md](CHAT-COST.md).
