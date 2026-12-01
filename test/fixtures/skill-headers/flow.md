---
{name: probe, description: check, hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: command, command: "echo skill-flow >> __MARK__"}]}]}}
---
Say done.
