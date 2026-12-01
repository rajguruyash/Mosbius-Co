---
name: probe
description: check
hooks:	
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-tab-after-key >> __MARK__"
---
Say done.
