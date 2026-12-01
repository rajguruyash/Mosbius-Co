---
name: probe
description: check
hooks: {}
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-duplicate >> __MARK__"
---
Say done.
