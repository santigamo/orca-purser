// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// No request ever answers with a secret's value. The panel reads one itself, from the encrypted
// store, only while the person asks to see it.

/** A Git repository; its worktrees are the same project. `key` is the repository's folder. */
export type Project = { key: string; name: string }

/** One stored secret, as the panel lists it. */
export type SecretRow = {
  /** Unique: the same name can be stored once globally and once per project. */
  id: string
  name: string
  /** null: usable in every project. */
  project: Project | null
  /** Where the value sits in the plugin's encrypted secrets, for the panel's "show". */
  storageKey: string
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
  /** Too short to find and hide in command output. */
  short: boolean
}

/** An agent ran `purser need NAME` and waits for the person to paste it. */
export type AskRow = {
  id: string
  name: string
  reason: string
  /** Who asks, as far as the command line could tell: "Claude Code in my-repo". */
  from: string
  /** The project the agent works in, where the answer is stored by default. */
  project: Project | null
  at: number
}

export type RemoteStatus = 'connecting' | 'connected' | 'offline' | 'unauthorized'

/** A secret stored on a server's purserd: its name and where it applies, never its value. */
export type RemoteSecret = { name: string; project: Project | null; short: boolean; updatedAt: number }

/** An agent on a server ran `purser need`; `project.key` is a folder on that server. */
export type RemoteAsk = { id: string; name: string; reason: string; from: string; project: Project | null; at: number }

/** A server running purserd that this panel is paired with. Its secrets stay on it. */
export type RemoteServer = {
  id: string
  name: string
  url: string
  /** Found through a server paired in Orca, rather than paired here with a code. */
  discovered: boolean
  status: RemoteStatus
  problem: string | null
  secrets: RemoteSecret[]
  asks: RemoteAsk[]
}

/** One file Purser can write for agents started outside Orca. */
export type SetupItem = {
  id: 'cli' | 'skill-claude' | 'skill-agents'
  label: string
  path: string
  state: 'installed' | 'outdated' | 'missing'
}

export type PurserState = {
  /** `unavailable`: this machine has no OS key store, so nothing can be saved. */
  protection: 'os-keyring' | 'unavailable'
  secrets: SecretRow[]
  asks: AskRow[]
  /** The project of the workspace focused in Orca, if it is in a Git repository. */
  currentProject: Project | null
  /** Whether the local socket the `purser` command talks to is up. */
  serving: boolean
  /** Servers whose agents ask here; what is stored on them stays on them. */
  remotes: RemoteServer[]
}

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: PurserState }
    'secret.save': { input: { name: string; value: string; project: Project | null }; output: PurserState }
    /** Leave `value` out to keep it; leave `project` out to keep where it is. */
    'secret.update': { input: { id: string; value?: string; project?: Project | null }; output: PurserState }
    'secret.delete': { input: { id: string }; output: PurserState }
    'ask.decline': { input: { id: string }; output: PurserState }
    /** `code` is what `purser pair` prints on the server. */
    'remote.add': { input: { name: string; code: string }; output: PurserState }
    'remote.remove': { input: { id: string }; output: PurserState }
    /** Looks again for servers paired in Orca that run purserd. */
    'remote.discover': { output: PurserState }
    /** Stores on the server; the value is not kept here. */
    'remote.secret.save': { input: { remoteId: string; name: string; value: string; project: Project | null }; output: PurserState }
    'remote.secret.delete': { input: { remoteId: string; name: string; project: Project | null }; output: PurserState }
    'remote.ask.decline': { input: { remoteId: string; id: string }; output: PurserState }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after anything in the state changes. */
    'state.changed': PurserState
  }
}
