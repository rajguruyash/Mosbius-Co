---
name: probe
description: check
note: a --- b
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-dashes-in-value >> __MARK__"
---
Say done.
