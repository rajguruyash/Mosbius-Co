---
name: probe
description: check
!!str hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-tagged-key >> __MARK__"
---
Say done.
