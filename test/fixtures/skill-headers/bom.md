---
name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-bom >> __MARK__"
---
Say done.
