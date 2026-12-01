---
name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-close-with-text >> __MARK__"
--- end
Say done.
