# Agent Notebook

A notebook where every step is its own AI agent, and the steps check each other. **[See what it does and get it](https://akshat-apps.vercel.app/agent-notebook)**

A Colab-style notebook for AI agents. Each step picks its own model, agent tool, thinking level and instructions. Steps read, check, search and rewrite each other. Add files or record your voice, or drive it all from code.

![Agent Notebook](docs/screenshot.jpg)

## Install (no setup)

1. Download one file: **[Windows](https://github.com/Akshat-Agrawal18/agent-notebook/releases/latest/download/AgentNotebook-Setup.exe)** · **[Mac (Apple chip)](https://github.com/Akshat-Agrawal18/agent-notebook/releases/latest/download/AgentNotebook-mac-apple-silicon.dmg)** · [Mac (Intel)](https://github.com/Akshat-Agrawal18/agent-notebook/releases/latest/download/AgentNotebook-mac-intel.dmg) · [Linux](https://github.com/Akshat-Agrawal18/agent-notebook/releases/latest/download/AgentNotebook-linux.deb)
2. Double-click it. On a Mac, drag Agent Notebook to Applications.
3. Open **Agent Notebook**. Your web browser shows it.

The first time, your computer may warn you because the app has no paid certificate. Windows: **More info**, then **Run anyway**. Mac: **System Settings → Privacy & Security → Open Anyway**.

## Counting users

Once a day this app sends a random number so its maker can count users, with the kind of computer (Windows, Mac or Linux). Nothing else: no words, keys, names or files. It sends nothing until you have seen the notice on the screen, and nothing in practice mode. Turn it off in **Settings**, or set `DO_NOT_TRACK=1`.

## Start from the code

1. Install [Node.js](https://nodejs.org) 20 or newer.
2. Download this repo.
3. Windows: double-click `start.bat`. Mac: double-click `start.command`. Linux: `./start.sh`.

Your browser opens. No packages to install, no build step. It starts in **practice mode**: free, no key, nothing leaves your computer.

## Use

| You want to | Do this |
|---|---|
| Run one step | **Play** (or Ctrl+Enter, Shift+Enter) |
| Run everything | **Play all** (unchanged steps are reused for free) |
| Connect a real AI | **Connect AI**: pick one, paste your key |
| Use another step's answer | Press its number under **Use answer**, or type `@step1` (`@step1.full`, `@step1.gist`, `@step1.md`; `@c1` works too) |
| Add a step between two | Brain name on the step → **Add step below** |
| Carry on a chat | **Keep talking** (new step, same `.md`) |
| Change what a step does | Press the brain name on the step: Ask, Check, Picture, Voice, Search or Note |
| Check work | Step type **Check**, or **Check its answer** (must contain, word limit, valid JSON, judge, retry) |
| Change another step's answer | **Check its answer** → **Also rewrite** |
| Several agents on one job | **How it thinks** → **How many AIs**, 2 to 5: plan, work side by side, merge |
| Let a small model write instructions | **Write it for me** (after Connect AI) |
| Add agent tools | **⋯** → **Coding helpers**: tick the ones you want, or add all |
| Add a picture, PDF, document, sound or video | **Add file**, drop it on the step, or paste it |
| Talk instead of typing | **Talk** (shown when the brain can hear) |
| Search your own material | Step type **Search**, then `@step1` from another step |
| Hear an answer | **Read to me** (a voice on your computer) |
| Run it from Python or JavaScript | [Use from code](#use-from-code) |

No dependencies and no build step. The page is about 30 KB over the wire.

## What a step takes

A step shows only the inputs its brain can use.

| Brain | Takes |
|---|---|
| Words only | words, text files, Word, Excel, PowerPoint, PDFs with selectable text (read on your computer) |
| Sees pictures | also pictures, PDFs, and six still pictures from a video (no sound) |
| Gemini | also sound and whole videos |
| Speech-to-text (for example `whisper-1`) | a recording or sound file |

The guess comes from the model's name (OpenRouter's model list says). If it is wrong, tick the right boxes under **How it thinks**. A file the brain cannot use is flagged, and the run stops before any call is made. Limit: 50 MB a file; providers may allow less.

An answer that is a picture or voice can feed a later step. A brain that cannot see or hear it gets the words behind it.

## Search steps

A **Search** step cuts its words and files into pieces and turns each into numbers (an embedding). A step that refers to it gets only the closest pieces: 3, 6 or 20 (**Earlier answers to send**: Less, Smart, All), or `@step1.full` for all.

- With an OpenAI or Google key it starts on their embedding model. You can pick OpenRouter, Mistral, Ollama or your own server.
- With no key it uses **free word search**: matches words, not meaning.
- `gemini-embedding-2` can also index pictures, sound and video.
- Unchanged material is not embedded twice.

## Use from code

Start the app, then run these from the repo folder. No packages needed.

```python
import sys; sys.path.insert(0, "clients")
import agent_notebook as nb

print(nb.notebooks())                                  # names and step ids
answers = nb.run("my-first-notebook",                  # {step: answer}
                 inputs={"c1": "Make the robot purple."})
print(answers["c3"])
```

```js
import { run } from './clients/agent-notebook.mjs';
const answers = await run('my-first-notebook', { inputs: { c1: 'Make the robot purple.' } });
console.log(answers.c3);
```

| Call | Does |
|---|---|
| `run(notebook, cell=…)` | one step, plus any it needs |
| `run(…, inputs={step: words})` | adds words for this run only |
| `run(…, files={step: [paths]})` | adds files for this run only |
| `run(…, fresh=True)` | asks again instead of reusing answers |
| `run(…, full=True)` | answers with pictures, sound, cost and errors |
| `search(notebook, step, query)` | closest pieces in a Search step you have run |
| `embed(texts)` | vectors; free word search unless you name a provider and model |

Other languages: the app writes its address and secret to `~/.agent-notebook/server.json`. Send that secret as the `x-notebook-token` header to `POST /api/v1/run`, `/api/v1/search`, `/api/v1/embed`, or `GET /api/v1/notebooks`.

It answers only programs on your own computer. Anything that can read that file can spend your keys, so do not share it or forward the port.

## Use it from your phone

There is an Android app. Your notebooks stay on your computer, and the phone reaches them over your own private Tailscale network. [How to set it up](phone/README.md).

## Your files

Plain files in `~/AgentNotebook/<notebook>/`:

```
AI.md          shared rules, sent to every step
cells/c1.md    exact instructions for step c1
files/c1/      what you added to step c1
notebook.json  steps and their settings
outputs/       latest answers and search indexes
work/          folder the agent tools work in
```

Keys live in `~/.agent-notebook/keys.json`, not in notebooks or this repo.

Files stay on your computer, except that a run sends them to the model you picked.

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

Any other command that reads a prompt on stdin can be added in **Settings** → **For experts**.

Files reach Claude Code, Codex, Gemini CLI and OpenCode (checked with a picture against a pretend model). Other tools get files only with **Do anything**.

## Saving money

The "biological" idea from the design notes, done with plain code so it costs nothing:

| Brain habit | What happens here |
|---|---|
| Attention | A long answer is cut to the lines that match the next step's job |
| Salience | Headings, numbers, decisions and code are kept first |
| Primacy and recency | Start and end are kept |
| Habituation | Repeated lines are dropped |
| Long-term memory | **Shared rules** → **Add highlights** stores a few lasting facts in `AI.md` |
| Reflex | An unchanged read-only step reuses its answer, no call made |

Also: a cheap "saver brain" for small jobs, Claude prompt caching of shared rules, and a spending limit per run. Shrinking drops text, so set **Earlier answers to send** to **All** when a step needs every word. No savings figure has been measured on real tasks yet.

## Safety

- Listens on `127.0.0.1` only, with a new secret link each start.
- Agent tools start as **Only read**. **Do anything** lets them run any command: use it only on folders you can afford to lose.
- One step's answer goes into the next step's prompt. It is marked as material, not orders, but a model can still be fooled, so keep powerful steps away from untrusted text.
- Connectors you tick in a step can act (send, change), not only read.

## Not yet

Code cells, sign-in for hosted connectors inside the app, turning a video's sound into words.

Nothing here has been run against a real provider yet: file, speech and embedding formats were checked against a pretend server only.

## Develop

```
npm test                                   # offline, pretend model server
node test/real-harnesses.mjs claude codex  # real agent tools, pretend model (add --files to attach a picture)
```
