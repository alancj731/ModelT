# ModelT

A small coding agent for the terminal. It reads and edits files, runs commands, searches the web and
remembers things between sessions. You choose the model: Claude, or anything with an OpenAI-compatible
API, including NVIDIA's free hosted models, OpenRouter, Groq, OpenAI, and Ollama on your own machine.

It is a TypeScript version of the Python agent `miniagent`. The two keep their files apart.

## Start

Needs Linux or macOS, Node 22.18 or newer, and [pnpm](https://pnpm.io). It uses `rg` (ripgrep) for
searching if you have it.

```bash
pnpm install
npm install --global .           # puts `modelt` on your PATH, linked to this folder
export NVIDIA_API_KEY=...        # free key from https://build.nvidia.com
modelt check                     # tests that the model can really use tools
cd ~/some/project && modelt
```

There is no build step: Node runs the TypeScript files directly, so a change here takes effect the next
time you start `modelt`.

## Use your own model

`modelt setup` asks for a provider, a model and the name of the variable that holds your key. It writes
`~/.config/modelt/config.toml`, which you can also edit by hand (see
[config.example.toml](config.example.toml)). A miniagent config works too, if you copy it there.

To try a model without configuring it, write `provider:model-id`:

```bash
modelt check nvidia:z-ai/glm-5.3-flash
modelt --model ollama:qwen3:8b        # needs a [providers.ollama] entry
```

Always run `check` first. Not every model handles tools, and free hosted models are sometimes overloaded and
do not answer at all. You can give `check` several models to see which are working right now.

### Claude

Run `modelt setup` and choose `anthropic`. It suggests Claude Opus 5.6, which costs $4 per million input
tokens and $20 per million output tokens, and which Anthropic only offers with 30-day data retention.

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
modelt check
```

- Every step sends the whole conversation again. Prompt caching makes that much cheaper, and it is always on.
- `context_window` decides when older messages are summarized, so a smaller number costs less.
- `effort` (`low` to `max`, default `medium`) sets how much work Claude puts into a reply.
- If Claude's safety system declines a request, Anthropic can retry it on another Claude model. ModelT
  tells you when that happens. If that fails too, your last message is taken out so that you can go on.

### Switching between Claude and other models

A session stays in one API format. When you switch from Claude to another provider or back, ModelT starts
a new session and offers to take a summary along. You can still resume the old one.

## Commands

| | |
|---|---|
| `modelt --resume [id]` | continue the last session in this folder |
| `/model [name]` | list or switch models |
| `/memory`, `/forget <id>` | see or delete memories |
| `/compact` | summarize older messages now (happens by itself at 75% full) |
| `/clear` | new session |
| `!command` | run a command yourself; the model sees the output |
| Ctrl-C | stop the current reply or command |

Put project rules in an `AGENTS.md` in the folder where you start ModelT. A session keeps the rules,
memories and tools it started with, so changes to them apply from the next session.

## Safety

- It asks before every shell command and file change, before reading outside the project, and before
  opening files that look like secrets.
- **There is no sandbox.** A command you approve runs with your full permissions, and commands can read
  anything you can. Read them before saying yes.
- Your code and command output go to the provider you choose. Check its terms before using private code.
- Sessions, memories and what you typed are stored unencrypted in `~/.local/share/modelt`, readable only
  by you.
- API keys are read from environment variables, never saved, and hidden from commands the agent runs.

## Web search

Set `TAVILY_API_KEY` (from [tavily.com](https://tavily.com)) and sessions you start after that can search
the web. Without a key the model is not offered the tool.

## How it works

| File | Job |
|---|---|
| `loop.ts` | the agent loop; start reading here |
| `api/` | the API formats, `openai.ts` and `anthropic.ts`, and sending and retrying in `connection.ts` |
| `tools.ts`, `process.ts` | the tools, and running commands |
| `permissions.ts` | what needs approval |
| `session.ts`, `compaction.ts` | saving and resuming, summarizing |
| `memory.ts`, `search.ts` | long-term memory, web search |
| `config.ts`, `prompt.ts` | models, and the system prompt |
| `app.ts`, `terminal.ts`, `input.ts` | the chat, what you see, what you type |
| `check.ts`, `setup.ts`, `cli.ts` | the `check` and `setup` commands, and the command line |

[GLOSSARY.md](GLOSSARY.md) explains the words used in the code, and [docs/adr](docs/adr) the decisions
behind it. `pnpm test` runs the tests, which need no key because they use a fake model server.
`pnpm check` checks types and style.
