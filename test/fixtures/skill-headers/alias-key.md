---
name: probe
description: check
word: &k hooks
*k :
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-alias-key >> __MARK__"
---
Say done.
