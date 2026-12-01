﻿---
name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-two-boms >> __MARK__"
---
Say done.
