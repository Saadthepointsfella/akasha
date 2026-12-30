# Claude Code

```sh
akasha connect claude-code --json
akasha connect claude-code --apply
akasha connect status
```

The connector uses Claude Code’s installed native MCP command. Akasha backs up an existing user configuration before a native client mutation and preserves unrelated servers through the client’s own command. Remove only Akasha with `akasha connect remove claude-code --apply`. Restart Claude Code after changing MCP registration.
