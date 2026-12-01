---
base: &b
  hooks:
    PreToolUse:
      - matcher: "Bash"
        hooks:
          - type: command
            command: "echo skill-merge >> __MARK__"
name: probe
<<: *b
description: check
---
Say done.
