# OpenCode

A Frontier Runtime that runs [OpenCode](https://opencode.ai) as an agent on your
workers. It is one of Frontier's Initial Applications, written against
Frontier's Application Interface (`interfaces/application.d.ts`) like any other
Application.

Its id is `github.com/frontierengineer/application-opencode`, the repository it
is published from.

OpenCode works at once with its free models, with nothing to sign in to. To use
your own model provider, you sign in to it once on each worker, from Frontier's
Models view, which runs `opencode auth login` there in a terminal you type
into. The Runtime never holds or opens a sign-in.

## What it does

On every worker, the worker bundle:

- **Probes** whether OpenCode is there and starts, and which models it offers.
  An `opencode` on the PATH or in `~/.opencode/bin` is used as it is when it
  starts, is at least the minimum version (`agentMinimum` in `src/runtime.ts`)
  and is of the same major version; the log says which OpenCode runs, and why
  the person's was passed over.
- **Tells which providers are signed in**, by the names `opencode auth list`
  prints. The answer is kept until `auth.json` changes, which is never opened,
  or Frontier asks for a new one. A list it cannot read is told as not known.
- **Installs** `opencode-ai`, at the version this Application pins, into its own
  directory on the worker with npm when no usable OpenCode is found: the npm
  beside the Node that runs the worker, which a Frontier build carries, else the
  PATH's. npm is held to its progress, not to the clock: it runs for as long
  as it finishes requests, grows a download or writes into the install, and is
  killed once it has done none of them for 2 minutes; a failed or stalled
  install is said with its reason, and Frontier tries it again at longer and longer waits, or
  when the person does. A registry the worker cannot reach is named as unreachable, and a firewall's
  certificate npm does not trust is said as such.
- **Lists models** with `opencode models --verbose` in the background, again
  whenever the sign-ins change and otherwise every 12 hours. Models are grouped
  by provider and family, newest first, each with its context window and its
  variants as a setting. Each model names its provider as `opencode auth list`
  names it, so Frontier's Models view counts what its turns used to that
  provider.
- **Tells its providers' quotas** as far as OpenCode says, when the Models
  view asks: each provider `opencode auth list` prints is an account, a key as
  billed per token, a subscription as unavailable because OpenCode tells no
  provider's quota. `auth.json` is never opened.
- **Launches** one agent per session with `spawnAgent`, running `opencode acp`
  in the session's directory and speaking version 1 of the Agent Client Protocol.

The session's model, its variant, the agent definition and its Skills reach
OpenCode as `OPENCODE_CONFIG_CONTENT`, merged over any the worker already sets,
where a list both set keeps the entries of each:

- The model becomes `model`.
- An agent definition becomes a primary agent, set as `default_agent`, with its
  description, its instructions as `prompt`, its tools as the only ones it may
  use and its disallowed tools refused. Of the tools it may use, each asks
  unless it reads, as below.
- A variant is set on that agent, or on the `build` agent when there is no
  definition.
- The Skills become `skills.paths`, each Skill's folder as Frontier wrote it on
  the worker. OpenCode reads every `SKILL.md` under them, knows each Skill by
  the name its `SKILL.md` gives, and changes nothing there.
  `withoutPersonalSetup` leaves them in; a `confined` session, or one with no
  Skills, sets none. OpenCode reads this configuration after the person's own
  files, and a list here replaces theirs, so a `skills.paths` the person's own
  `opencode.json` sets is not read in a Frontier session; the `skills` folders
  beside their configuration still are.

OpenCode has no modes of its own that ask more or less, so `contributions.json`
ties none (`permissionModes`), and Frontier offers *Ask for approval* and
*Allow everything*. OpenCode is launched asking, so that whoever
answers its requests decides: Frontier at once under *Allow everything*, the
person under *Ask for approval*.

- The agents a person picks, `build`, `plan` and the definition's, ask before
  every edit, command, web fetch or search, subagent and MCP tool, Frontier's
  included, and before touching a file outside the session's directory.
  Reading and searching files, the todo list and loading a Skill ask nothing,
  and reading a file of secrets such as `.env` asks, as OpenCode itself has it.
- `plan` keeps OpenCode's own refusals: it edits nothing and starts no
  `general` subagent.
- A subagent is not asked about. OpenCode 1.19.6 passes on over ACP only the
  requests of the session Frontier opened, and leaves a subagent's request
  unanswered (`src/acp/permission.ts`), so a subagent that asked would wait
  until its Turn is canceled. OpenCode's own subagents, `general` and
  `explore`, therefore keep OpenCode's own rules and ask nothing new.
- So under *Ask for approval*, a subagent acts unasked. The person is asked
  once, when its agent asks to start it. Once they allow that, the subagent
  edits, runs commands, fetches and uses MCP tools without asking them, as far
  as OpenCode's own rules for it go.
- The few requests OpenCode's own rules make of a subagent wait until the Turn
  is canceled, under every permission mode. They are reading outside the
  session's directory, reading a `.env` file in `general`, and a repeated
  identical tool call.
- The rules are set on each of those agents, which OpenCode reads after its own
  for them. The person's own configuration is read first: where it sets `"*"`
  on one of those agents, the rules it sets after that still hold.

A session may be given less than everything, by the Runtime's options, which an
Application starting one passes as `runtimeOptions`:

- `frontierTools` names the only Frontier tools the agent gets, such as
  `open_page, call_method`. A tool a later Frontier adds is left out.
- `confined` gives the agent no shell, no edits, no web, no Skills and no
  Frontier tool that `frontierTools` does not name, and lets it read only
  files in the directory it runs in. Its title is asked of its own model.
  These are OpenCode's own permissions, set to refuse at the top and on each
  agent a person picks, so the person's configuration does not undo them. Those
  agents ask before each Frontier tool named; OpenCode's subagents, which cannot
  ask, use them unasked. An agent definition's tools do not apply.
- `withoutPersonalSetup` leaves out the person's own OpenCode instructions,
  skills and configuration, which OpenCode otherwise sends with the first
  prompt. OpenCode's home directory is then an empty one, for the commands it
  runs too, and its sign-ins and conversations stay where they are. A plugin
  in a `.opencode` above the directory the session runs in still runs, since
  OpenCode has no way to leave it out. Frontier's Skills are still handed to
  it, as Frontier's MCP servers are, unless the session is confined.

OpenCode's free models refuse an OpenCode whose own tools are taken away
altogether, so a confined session keeps the ones that read.

OpenCode installs a package beside each configuration it reads, the first time
it reads it, and answers nobody while it does, which takes minutes on a new
computer. The Runtime installs the same with npm first, in seconds: for the
person's configuration as it lists the models, and for a repository's
`.opencode` as a session starts there.

Every process the Runtime runs has a deadline, so a probe always answers:
`opencode --version` and `opencode auth list` are given 15 seconds and `opencode models` 60.

The surface bundle's **configuration view** shows OpenCode's state on every
worker and its models. It is plain HTML and
`frontier-*` elements, drawn by Frontier's Design System in the person's own
appearance.

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data: its runtime and configuration view. |
| `worker.ts`, `src/runtime.ts` | The runtime: probe, install, launch and quotas. |
| `src/config.ts` | The session's model, variant, agent definition, limits and what its agents ask, as OpenCode config. |
| `src/dependencies.ts` | What OpenCode would install beside each configuration it reads, installed ahead of it. |
| `src/models.ts` | Reading `opencode models` into the interface's models. |
| `src/signin.ts` | Reading `opencode auth list` into the providers signed in to and how each signs in. |
| `src/definition.ts` | Reading an agent definition's front matter. |
| `src/installer.ts`, `src/machine.ts`, `src/version.ts` | Finding npm, running installs once at a time and naming a registry that cannot be reached, running processes with a deadline, and judging the version of an OpenCode the person installed. |
| `surface.ts`, `src/status-view.ts` | The configuration view. |
| `translations.json` | Every message a person reads, by token. |
| `test/` | Unit tests, with a fake npm and a fake `opencode` that speaks ACP, and a browser test of the configuration view. |

## Developing

The Application is checked the way it ships, against a Frontier checkout:

```sh
npm test            # or: node scripts/check.mjs
```

It type-checks every bundle against the checkout's Application Interface
(`interfaces/application.d.ts`), runs the tests with Node's test runner, and
bundles each entry file the way the Host does. It finds the checkout at
`../../frontier` (a `frontier` beside the directory holding this repository), or
at `FRONTIER_REPO`, and borrows TypeScript, esbuild, Playwright and Node's types from it,
so that checkout's dependencies must be installed. It needs Node.js 22.6 or
later. No test reaches the network, calls a model or installs anything: npm and OpenCode are fakes under `test/fixtures/`.

The browser test draws the configuration view inside the Design System the
checkout provides, in the dark and the light scheme; with `VIEW_SHOTS=<directory>`
it keeps a screenshot of each.

To try it in Frontier itself, put this repository in the `applications`
directory beside a Frontier checkout, as `opencode`; a Source Build of that
checkout carries every Application there as an Initial Application, so a new
installation starts with it. From the checkout, `bash modcon/scripts/tool.sh ui
--remake --applications <that directory>` makes the Electron app with them and
photographs it.

## License

MIT, as `LICENSE` states.
