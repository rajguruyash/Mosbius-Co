---
name: probe
description: check
Hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-capital >> __MARK__"
---
Say done.
