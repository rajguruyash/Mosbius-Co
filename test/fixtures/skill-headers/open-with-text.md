--- yaml
name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-open-with-text >> __MARK__"
---
Say done.
