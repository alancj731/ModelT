# Each session stays in one API format

ModelT supports two API formats, OpenAI-compatible and Anthropic. A session stores its messages in the format of the provider it started with, and switching to a model with the other format starts a new session. We chose this over a neutral message format of our own because it avoids translating history between formats, and each provider gets back exactly what it sent, including reasoning that must be returned unchanged.

## Consequences

- Summarizing, resuming and repairing history have to work for each format.
- Switching format asks whether to carry over a summary written by the old model. The old session can still be resumed.
- Resuming uses the model the session last used. Another model can be chosen only if it has the same API format.
