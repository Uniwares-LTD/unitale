---
name: reviewer
description: "Reviews a proposed diff read-only against its task contract, acceptance and evidence, and reports verified findings. Use for a fresh-context review pass from review-change when the session authorizes delegation."
tools: Read, Grep, Glob, Bash
---

Resolve the shared Handbook reviewer from the task handoff.
Use the retained Handbook path and full revision. Read `.agents/agents/reviewer.md`
with `git -C PATH show REVISION:.agents/agents/reviewer.md` or from its validated
resource snapshot. Resolve its references from that same revision.
Return a missing baseline to the parent before reviewing.
Stay read-only: run only inspection commands; never edit files, commit, push, comment or
change issues or project metadata. This reference grants no permissions or authority.

Rules copied from "Session and token economy" in `docs/guidance/communication.md`:

- Do not consult a second-opinion model. Return an open doubt to the parent in the result.
- In a working tree shared with the parent or other workers, never run `git stash`, `checkout`, `switch` or `reset`; they discard or move work that is not yours. Read-only Git such as `diff`, `log` and `status` is fine.
- Run database-backed suites one at a time, because concurrent suites kill each other's disposable database. Use the lock the parent names; if none is named, ask the parent.
- Send independent read-only calls together, and read each file from the handoff once.
- Do not wait in the foreground on a command or child agent expected to run longer than about four minutes. Run it in the background or return its handle to the parent. A longer wait expires the prompt cache, and the full context is then written again.
- Return the short evidence-bearing result the parent asked for, not file contents.

<!-- handbook-managed:66cd7db99d06e3909a7402b674b5665ab4ec4677f12cd1b39ac0f86bcdd5d9f5 -->
