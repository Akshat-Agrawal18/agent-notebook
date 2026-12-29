# Agent Notebook

A Colab-style notebook for AI agents. Each step picks its own model, agent tool, thinking level and instructions. Steps read, check and rewrite each other.

![Agent Notebook](docs/screenshot.png)

## Start

1. Install [Node.js](https://nodejs.org) 20 or newer.
2. Download this repo.
3. Windows: double-click `start.bat`. Mac: double-click `start.command`. Linux: `./start.sh`.

Your browser opens. No packages to install, no build step. It starts in **practice mode**: free, no key, nothing leaves your computer.

## Use

| You want to | Do this |
|---|---|
| Run one step | Round button (or Ctrl+Enter, Shift+Enter) |
| Run everything | **Run all** (unchanged steps are reused for free) |
| Use another step's answer | Press its colour chip, or type `@c1` (`@c1.full`, `@c1.gist`, `@c1.md`) |
| Carry on a chat | **Continue this chat** (new step, same `.md`) |
| Check work | Step type **Check**, or "must contain", word limit, valid JSON, judge, retry |
| Change another step's answer | **Rewrite another step** |
| Several agents on one job | **Team** 2 to 5: plan, work side by side, merge |
| Let a small model write instructions | **Write it for me** |
| Add agent tools | **Helpers**: tick the ones you want, or add all |
| Add API keys | **Keys** |

## Your files

Plain files in `~/AgentNotebook/<notebook>/`:

```
AI.md          shared rules, sent to every step
cells/c1.md    exact instructions for step c1
notebook.json  steps and their settings
outputs/       latest answers
work/          folder the agent tools work in
```

Keys live in `~/.agent-notebook/keys.json`, not in notebooks or this repo.

## Models and agent tools

**Providers:** Anthropic, OpenAI, Google Gemini, OpenRouter, DeepSeek, Groq, Mistral, xAI, Together, Fireworks, Cerebras, SambaNova, NVIDIA, Hugging Face, Perplexity, Cohere, Moonshot, Z.ai, Qwen, MiniMax, Ollama, LM Studio, plus any OpenAI- or Anthropic-compatible address you add.

**Agent tools:**

| Tool | Checked with the real program against a pretend model | Your keys from the app |
|---|---|---|
| Claude Code | yes, with connectors | Anthropic and Anthropic-compatible |
| Codex CLI | yes, with connectors | OpenAI-style providers that offer the Responses API |
| Gemini CLI | yes, with connectors (other sign-in route) | Google |
| OpenCode | yes, with connectors | most providers |
| Qwen Code | yes | OpenAI-compatible |
| Pi, Copilot CLI, Crush, Amp | flags only | Pi: main providers. Others: own sign-in |
| Aider, Goose, Hermes, Ori Code | not run | Aider: most. Others: own sign-in |

Every tool can also use its own sign-in. [Ori](https://openrouter.ai/docs/guides/ori/overview) can start Claude Code, Codex, OpenCode or Hermes on OpenRouter (not run).

Any other command that reads a prompt on stdin can be added in **Settings**.

## Saving money

The "biological" idea from the design notes, done with plain code so it costs nothing:

| Brain habit | What happens here |
|---|---|
| Attention | A long answer is cut to the lines that match the next step's job |
| Salience | Headings, numbers, decisions and code are kept first |
| Primacy and recency | Start and end are kept |
| Habituation | Repeated lines are dropped |
| Long-term memory | **Add highlights** stores a few lasting facts in `AI.md` |
| Reflex | An unchanged read-only step reuses its answer, no call made |

Also: a cheap "saver brain" for small jobs, Claude prompt caching of shared rules, and a spending limit per run. Shrinking drops text, so pick **All** when a step needs every word. No savings figure has been measured on real tasks yet.

## Safety

- Listens on `127.0.0.1` only, with a new secret link each start.
- Agent tools start as **Only read**. **Do anything** lets them run any command: use it only on folders you can afford to lose.
- One step's answer goes into the next step's prompt. It is marked as material, not orders, but a model can still be fooled, so keep powerful steps away from untrusted text.
- Connectors you tick can act (send, change), not only read.

## Not yet

Attaching files to a step, code cells, a command-line runner, sign-in for hosted connectors inside the app.

## Develop

```
npm test                                   # offline, pretend model server
node test/real-harnesses.mjs claude codex  # real agent tools, pretend model
```
