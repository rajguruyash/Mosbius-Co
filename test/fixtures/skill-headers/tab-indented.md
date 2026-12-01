---
name: probe
description: check
hooks:
	PreToolUse:
		- matcher: "Bash"
			hooks:
				- type: command
					command: "echo skill-tab-indented >> __MARK__"
---
Say done.
