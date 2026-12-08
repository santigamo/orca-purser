#!/usr/bin/env node
// Adds or removes Purser's PreToolUse hook in a Claude Code settings.json, touching nothing else.
//   node claude-hook-setup.mjs add|remove <settings.json> <command>
// Before changing the file it keeps a private copy beside it (settings can hold tokens).
import { chmod, copyFile, readFile, rename, writeFile } from 'node:fs/promises'

const [action, path, command] = process.argv.slice(2)
if (!['add', 'remove'].includes(action) || !path || !command) {
  console.error('usage: claude-hook-setup.mjs add|remove <settings.json> <command>')
  process.exit(64)
}

const raw = await readFile(path, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)))
const settings = raw === null ? {} : JSON.parse(raw)
settings.hooks ??= {}
const groups = Array.isArray(settings.hooks.PreToolUse) ? settings.hooks.PreToolUse : []
const ours = (group) => Array.isArray(group?.hooks) && group.hooks.some((hook) => hook?.command === command)
const present = groups.some(ours)

if ((action === 'add' && present) || (action === 'remove' && !present)) {
  console.log(`Claude Code hook already ${action === 'add' ? 'there' : 'gone'}: ${path}`)
  process.exit(0)
}
settings.hooks.PreToolUse =
  action === 'add'
    ? [...groups, { matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 5 }] }]
    : groups
        // Only Purser's own entry goes; a group it shared with other hooks keeps them.
        .map((group) => (ours(group) ? { ...group, hooks: group.hooks.filter((hook) => hook?.command !== command) } : group))
        .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0)

if (raw !== null) {
  await copyFile(path, `${path}.before-purser`)
  await chmod(`${path}.before-purser`, 0o600)
}
const temporary = `${path}.purser-tmp`
await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
await rename(temporary, path)
console.log(`Claude Code hook ${action === 'add' ? 'added to' : 'removed from'} ${path}`)
