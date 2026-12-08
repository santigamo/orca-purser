#!/bin/sh
# Installs purserd for the current user on a Linux server, from an unpacked copy of this repo:
#   sh daemon/install.sh <ssh-host> [--listen <private-ip>:<port>] [--trust-login <tailscale-login>]
#   e.g. sh daemon/install.sh client-vps --listen 100.88.0.12:7461 --trust-login me@example.com
# With --listen, the Purser panel of Orca on the person's computer connects on that address
# (use the server's Tailscale IP, never a public one). With --trust-login too, purserd only takes
# that person's untagged Tailscale devices and there is nothing to pair; without it, `purser pair`
# prints a code to paste in the panel.
# Idempotent. Needs Node 20+ and systemd user services (with linger, so it runs without a login).
# Secrets already stored stay where they are (~/.purser/vault.enc and vault.key).
set -eu

host=${1:?usage: sh daemon/install.sh <ssh-host> [--listen <private-ip>:<port>]}
case $host in -*|*[!A-Za-z0-9._-]*) echo "install: odd host name: $host" >&2; exit 64 ;; esac
listen=
trust_login=
shift
while [ $# -gt 0 ]; do
  case $1 in
    --listen)
      listen=${2:?--listen needs <private-ip>:<port>}
      case $listen in *[!0-9.:]*|:*|*:) echo "install: --listen takes an IPv4 address and port, such as 100.64.0.1:7461" >&2; exit 64 ;; esac
      shift 2 ;;
    --trust-login)
      trust_login=${2:?--trust-login needs a Tailscale login}
      case $trust_login in -*|*[!A-Za-z0-9._@+-]*|*@*@*|*@|@*) echo "install: odd login: $trust_login" >&2; exit 64 ;; esac
      case $trust_login in *@*) ;; *) echo "install: --trust-login takes the Tailscale login, such as me@example.com" >&2; exit 64 ;; esac
      command -v tailscale >/dev/null || { echo "install: --trust-login needs the tailscale command on this server" >&2; exit 69; }
      shift 2 ;;
    *) echo "install: unexpected $1" >&2; exit 64 ;;
  esac
done
[ -z "$trust_login" ] || [ -n "$listen" ] || { echo "install: --trust-login needs --listen" >&2; exit 64; }
src=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
app="$HOME/.purser/app"
umask 077

# The launcher and the service name Node by its full path: ssh commands and systemd get no login PATH.
node_bin=$(command -v node) || { echo "install: Node.js is missing" >&2; exit 69; }
"$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' ||
  { echo "install: Node 20 or newer is needed ($node_bin is $("$node_bin" --version))" >&2; exit 69; }
case $node_bin in *[!A-Za-z0-9._/-]*) echo "install: odd path for node: $node_bin" >&2; exit 69 ;; esac
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

# 1. The code, in a stable place.
install -d -m 700 "$HOME/.purser"
rm -rf "$app.new"
mkdir -p "$app.new"
cp -R "$src/cli" "$src/daemon" "$app.new/"
chmod -R go-rwx "$app.new"
rm -rf "$app.old"
[ ! -e "$app" ] || mv "$app" "$app.old"
mv "$app.new" "$app"
rm -rf "$app.old"

# 2. The command, on PATH for agents and reachable over ssh as .local/bin/purser.
install -d -m 755 "$HOME/.local/bin"
printf '#!/bin/sh\n# Written by Purser (daemon/install.sh). Safe to delete.\nexec %s "$HOME/.purser/app/cli/purser.mjs" "$@"\n' "$node_bin" > "$HOME/.local/bin/purser.new"
chmod 755 "$HOME/.local/bin/purser.new"
mv "$HOME/.local/bin/purser.new" "$HOME/.local/bin/purser"

# 3. The service.
unit_dir="$HOME/.config/systemd/user"
install -d -m 755 "$unit_dir"
sed -e "s/^Environment=PURSER_SSH_HOST=.*/Environment=PURSER_SSH_HOST=$host/" \
  -e "s/^Environment=PURSER_LISTEN=.*/Environment=PURSER_LISTEN=$listen/" \
  -e "s/^Environment=PURSER_TRUST_LOGIN=.*/Environment=PURSER_TRUST_LOGIN=$trust_login/" \
  -e "s#^ExecStart=/usr/bin/env node #ExecStart=$node_bin #" "$src/daemon/purserd.service" > "$unit_dir/purserd.service"
chmod 644 "$unit_dir/purserd.service"
systemctl --user daemon-reload
systemctl --user enable purserd.service >/dev/null 2>&1
systemctl --user restart purserd.service

# 4. The skill, for Claude Code and for Codex and other agents.
for dir in "$HOME/.claude/skills/purser" "$HOME/.agents/skills/purser"; do
  install -d -m 755 "$dir"
  cp "$src/daemon/SKILL.md" "$dir/SKILL.md"
  chmod 644 "$dir/SKILL.md"
done

# 5. Claude Code's PreToolUse hook, added once; a copy of the settings is kept beside them.
case $HOME in *[!A-Za-z0-9._/-]*) echo "install: odd home folder: $HOME" >&2; exit 69 ;; esac
"$node_bin" "$src/daemon/claude-hook-setup.mjs" add "$HOME/.claude/settings.json" "$HOME/.local/bin/purser hook claude"

sleep 1
systemctl --user is-active --quiet purserd.service || { echo "install: purserd did not start; see journalctl --user -u purserd" >&2; exit 1; }
echo "purserd installed for $(id -un). Store a secret from your computer: ssh -t $host .local/bin/purser set NAME"
if [ -n "$trust_login" ]; then
  echo "The Purser panel in Orca finds this server on its own for $trust_login's devices on Tailscale."
elif [ -n "$listen" ]; then
  echo "Connect the Purser panel in Orca: ssh $host .local/bin/purser pair | pbcopy, then paste it in the panel (Pair a server)"
fi
