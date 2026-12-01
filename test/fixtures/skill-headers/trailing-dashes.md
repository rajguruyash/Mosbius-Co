---  
name: probe
description: check
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo skill-trailing-dashes >> __MARK__"
---  
Say done.
