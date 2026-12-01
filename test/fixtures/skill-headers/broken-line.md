---
name: probe
description: check
tools: [unclosed
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-broken-line >> __MARK__"
---
Say done.
