---
name: probe
description: check
? hooks
:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-explicit >> __MARK__"
---
Say done.
