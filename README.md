<p align="center"><img src="images/cover.png" alt="Purser: an agent asks for a key, you paste it in Orca, the agent uses it by name and its output never shows it" width="800"></p>

# Purser

Stop pasting API keys into the chat. Purser is an [Orca](https://github.com/stablyai/orca)
plugin: when an agent needs a key, it asks, Orca shows a masked field next to the conversation,
you paste, and the agent goes on. Claude Code, Codex and any other CLI use the key by name and
never see the value.

```
agent:  purser need STRIPE_API_KEY "to read the test balance"
you:    (the Purser panel opens next to the chat; paste the key)
agent:  purser run -- curl -u {{STRIPE_API_KEY}}: https://api.stripe.com/v1/balance
        → wherever the value would appear, the output shows [purser:STRIPE_API_KEY]
```

## Install

From a terminal:

```
orca plugin install santigamo/orca-purser
```

Orca lists the access Purser asks for before it runs. There is nothing else to set up: every
Claude Code and Codex agent Orca starts afterwards already knows how to use it.

## Use

- **An agent needs a key.** It runs `purser need NAME`. You get a notification, the Purser panel
  opens beside the conversation with the field ready, you paste and press Save. The agent picks
  it up on its own. Decline if you would rather not give it.
- **You add one yourself.** The **+** at the top of the panel.
- **Per project.** A key belongs to one project (a Git repository, all its worktrees included)
  or to all of them. Inside a project its own key wins over a global one with the same name, so
  `STRIPE_API_KEY` can hold a different key for each client, and an agent working on one
  client's repository never gets another client's key. What an agent asks for is stored in its
  project unless you pick "All projects".
- **Manage.** Each key can be shown for 10 seconds, edited (new value, or moved to another
  project) or deleted.

## How it works

- **Storage.** Values live in Orca's encrypted plugin secrets, protected by your OS key store
  (macOS Keychain, libsecret, DPAPI). Names and timestamps live in plugin storage. The worker
  never hands a value to anyone but the command it runs; "Show" reads the value inside the panel
  itself.
- **The `purser` command** talks to the plugin over a Unix socket in `~/.purser` (folder `0700`,
  socket `0600`). `run` fills `{{NAME}}` in arguments, puts the project's keys in the child's
  environment, and replaces values (plain, base64, hex, URL-encoded) in its output.
- **Nothing to install.** When Orca starts an agent, Purser gives it `$PURSER_CLI` and a short
  set of instructions: Claude Code through `--append-system-prompt`, Codex through
  `-c developer_instructions=...` (left out when you pass your own). A Claude Code Bash call that
  reads `$NAME` its shell does not have is stopped with how to use `purser run` instead.
- **Agents outside Orca (optional).** The palette command "Purser: Set up agents outside Orca"
  installs a `purser` command into `~/.local/bin` and a skill into `~/.claude/skills` and
  `~/.agents/skills`; "Purser: Remove setup for agents outside Orca" undoes it.

## On a server without a screen (purserd)

Orca's headless server (`orca serve`) does not run plugins, so agents on a remote machine get
no Purser from the plugin. `purserd` is a small daemon for that machine: the same `purser`
command, with secrets kept on the server itself, never on your computer.

On the server, from a copy of this repository:

```
git clone https://github.com/santigamo/orca-purser && cd orca-purser
sh daemon/install.sh my-server --listen 100.88.0.12:7461 --trust-login me@example.com
```

`my-server` is the name you `ssh` to from your computer, `100.88.0.12` the server's Tailscale
address and `me@example.com` your Tailscale login.

- **Storage.** An AES-256-GCM file in `~/.purser/vault.enc`, its key beside it in `vault.key`
  (both `0600`). There is no OS key store on a server, so this guards against copies of the
  vault on its own, not against someone with your user on the server.
- **Answering from Orca.** The Purser panel on your computer shows the server's keys (names
  only) and its agents' requests, and lets you paste, replace, delete or decline. Values go to
  the server and are not kept on your computer; nothing over the network can read one back.
- **Finding the server.** With `--trust-login`, `purserd` asks Tailscale who is calling and only
  takes untagged devices of that login, so there is nothing to pair: the panel looks at the
  servers you paired in Orca whose address is a Tailscale IP (`100.64.0.0/10`, not a MagicDNS
  name) and tries port `7461`. Tag your servers in Tailscale, or another server of yours would
  count as one of your devices. Without `--trust-login`, run `purser pair` on the server and
  paste the code it prints with "Pair a server by code" in the panel.
- **Without the panel.** When Orca is not open, `purser need` gives the agent a command for you
  to run: `ssh -t my-server .local/bin/purser set NAME`, which reads the value hidden.
- **Agents.** The command goes to `~/.local/bin/purser` (the installer does not touch your shell
  profile, so put that folder on the agents' `PATH`). The installer adds a skill to
  `~/.claude/skills` and `~/.agents/skills`, and a Claude Code hook that stops `$NAME` used
  outside `purser run` (backup of your settings in `settings.json.before-purser`).

Needs Linux with systemd user services (lingering enabled) and Node 20 or later. No root.

## What it does not protect against

Purser keeps keys out of the chat and the transcript, and on screen only while you ask to see
one. It is not a sandbox: an agent running as your user can still run `purser run -- printenv`
and transform the output in ways the filter does not catch. Treat it as protection against
accidents, not against a hostile agent.

## Requirements

Orca 1.4.248 or later on macOS or Linux, with an OS key store (the macOS Keychain, or libsecret
such as GNOME Keyring). Node.js on the agent's PATH, or none: the command falls back to the Node
inside Orca. Tested on macOS, and `purserd` on Debian. Windows is not covered yet.

## Develop

```
npm install
npm run check          # validate, type-check, test, render the panel
orca plugin dev load .
npm run images         # re-render images/*.png from the SVGs (needs Chrome or Chromium)
```

Tests run against a temporary home (`PURSER_HOME_DIR`) and a stand-in `orca` command, never the
real `~/.purser` or your Orca.

## License

MIT. The cover uses Barlow Condensed (SIL Open Font License, `images/fonts/OFL.txt`).
