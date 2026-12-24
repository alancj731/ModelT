# The start of a session never changes

The system prompt and tool list are saved when a session starts and sent unchanged for its whole life, including after a resume or an upgrade of ModelT. Any update is a new message at the end, and it stays there. Newer Claude models reject a request when the system prompt, the tools or an earlier message changed after the model's thinking. We follow the same rule for OpenAI-compatible sessions so that there is only one behaviour to test.

## Consequences

- Edits to `AGENTS.md`, new memories and changed tool descriptions reach the system prompt only in the next session.
- `/forget` deletes the memory and tells the model to ignore it, but its text stays in the current session.
- A turn that Claude's safety system declines is taken out of what the model sees, because everything after it would be declined too. This is safe, since nothing that stays came after it. The session file keeps the record.
- Advice after a cut-off reply is a message at the end, not an edit to the system prompt.
- Compaction is the one exception: it replaces older messages. In Claude sessions it must also remove the thinking from the recent messages it keeps, because that thinking followed the messages that are gone.
