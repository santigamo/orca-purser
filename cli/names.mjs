// Secret names, for the parts of Purser that run without Orca (purserd and the Claude Code hook).
// Same rules as src/names.ts, which the plugin and its panel use.

const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/

const RESERVED = new Set([
  'PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'OLDPWD', 'IFS', 'ENV', 'BASH_ENV', 'ZDOTDIR', 'TERM',
  'TMPDIR', 'LANG', 'EDITOR', 'VISUAL', 'PAGER', 'PS1', 'PS4', 'PROMPT_COMMAND', 'NODE_OPTIONS',
  'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYOPT', 'PERL5OPT', 'JAVA_TOOL_OPTIONS',
  'ELECTRON_RUN_AS_NODE'
])
const RESERVED_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'PURSER_', 'ORCA_', 'LC_', 'XDG_']

export const MIN_REDACT_LENGTH = 6

/** "stripe key" and "$stripe-key" both become STRIPE_KEY. */
export function normalizeName(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^\$\{?/, '')
    .replace(/\}$/, '')
    .replace(/[\s.-]+/g, '_')
    .toUpperCase()
}

/** Why `name` cannot be used; null when it is fine. */
export function nameProblem(name) {
  if (!name) return 'give it a name, such as STRIPE_API_KEY'
  if (!NAME.test(name)) {
    return /^[0-9]/.test(name) ? 'a name cannot start with a digit' : 'use letters, digits and underscores only, at most 64'
  }
  if (RESERVED.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return `${name} changes how the shell or a tool behaves, so it cannot hold a secret`
  }
  return null
}

/** Pasted values often carry a stray newline or space; nothing inside the value is touched. */
export function cleanValue(raw) {
  return String(raw ?? '').replace(/^\s+|\s+$/g, '')
}

/** Whether `command` reads `$NAME` or `${NAME...}`. */
export function referencesName(command, name) {
  return new RegExp(`\\$(?:${name}(?![A-Za-z0-9_])|\\{${name}[}:#%/^,-])`).test(command)
}

/** Whether `command` already goes through Purser: by name, by full path, or by $PURSER_CLI. */
export function goesThroughPurser(command) {
  return /(^|[\s/;&|("'])purser["']?(\s|$)|\$\{?PURSER_CLI\b/.test(command)
}
