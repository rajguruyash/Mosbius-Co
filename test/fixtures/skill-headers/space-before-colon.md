---
name: probe
description: check
hooks :
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-space-before-colon >> __MARK__"
---
Say done.
