---
name: probe
description: check
when: use when: this
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-bad-yaml >> __MARK__"
---
Say done.
