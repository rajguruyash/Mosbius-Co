---
name: probe
description: |
  a
--- b
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-late-close >> __MARK__"
---
Say done.
