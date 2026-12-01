---


name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-blank-after-open >> __MARK__"
---
Say done.
