# ModelT

A small coding agent for the terminal. It works in one folder, uses tools to read, change and run things there, and asks the user before doing anything risky.

## Language

**Turn**:
One user message and everything it leads to, up to the final answer. A turn has one or more steps.
_Avoid_: Exchange, round, using "turn" for a single model reply

**Step**:
One model reply plus the tool calls it asks for and their results.
_Avoid_: Iteration, cycle

**Session**:
The saved record of one conversation, which can be resumed later. A session stays in one API format.
_Avoid_: Conversation (for the saved record), chat, thread

**Compaction**:
Replacing older messages with a summary in what the model sees. The session keeps the full record.
_Avoid_: Truncation, pruning

**Approval**:
The user's answer to a request to do something: yes, always, no, or no with an instruction. "Always" lasts until the agent quits. Email is written and sent one approval at a time, without "always".
_Avoid_: Permission, confirmation

**Provider**:
A service that hosts models, such as NVIDIA or Anthropic. Each provider accepts one API format.
_Avoid_: Vendor, backend, host

**API format**:
The style of request and reply a provider uses: OpenAI-compatible or Anthropic.
_Avoid_: Protocol, provider type, dialect
