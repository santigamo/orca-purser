// purserd's store: every secret in one file encrypted with AES-256-GCM, the key in a file beside
// it that only this user can read. For servers with no OS key store (a headless VPS). It keeps
// values out of repos, .env files and agents' environments, and a copy of the vault alone is
// useless; anyone who can read this user's files can still decrypt it, as with Orca's own
// headless vault. The server is meant to belong to one client and be wiped when the work ends.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MIN_REDACT_LENGTH } from '../cli/names.mjs'

const FORMAT = 'purser-vault-v1'

/** Global secrets keep their bare name as id; project ones hash the project, as the plugin does. */
export function secretId(name, project) {
  if (!project) return name
  const hash = createHash('sha256').update(project.key).digest('hex').slice(0, 16)
  return `p:${hash}:${name}`
}

async function writePrivate(path, content) {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

const readIfThere = (path, encoding) =>
  readFile(path, encoding).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)))

export class Vault {
  constructor(dir) {
    this.dir = dir
    this.keyPath = join(dir, 'vault.key')
    this.path = join(dir, 'vault.enc')
    this.secrets = {}
    this.key = null
    /** Writes go out one after another, each with the state at the moment it runs. */
    this.writing = Promise.resolve()
  }

  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await chmod(this.dir, 0o700)
    const raw = await readIfThere(this.path, 'utf8')
    this.key = await readIfThere(this.keyPath)
    if (!this.key) {
      // A vault without its key cannot be read; a new key would only hide that.
      if (raw !== null) throw new Error(`${this.path} exists but ${this.keyPath} is missing: restore the key or move the vault away`)
      this.key = randomBytes(32)
      await writePrivate(this.keyPath, this.key)
    }
    if (this.key.length !== 32) throw new Error(`${this.keyPath} is not a 32-byte key`)
    await chmod(this.keyPath, 0o600)
    if (raw === null) return
    await chmod(this.path, 0o600)
    const box = JSON.parse(raw)
    if (box.format !== FORMAT) throw new Error(`${this.path} is not a Purser vault`)
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(box.iv, 'base64'))
    decipher.setAAD(Buffer.from(FORMAT))
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'))
    let plain
    try {
      plain = Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()])
    } catch {
      throw new Error(`${this.path} cannot be decrypted with ${this.keyPath}: wrong key or a damaged file`)
    }
    this.secrets = Object.assign(Object.create(null), JSON.parse(plain.toString('utf8')).secrets ?? {})
  }

  /** Queues a write of the state as it is when the write runs, so a slow one never lands last with old data. */
  save() {
    const next = this.writing.then(() => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.key, iv)
      cipher.setAAD(Buffer.from(FORMAT))
      const data = Buffer.concat([cipher.update(JSON.stringify({ secrets: this.secrets }), 'utf8'), cipher.final()])
      const box = { format: FORMAT, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
      return writePrivate(this.path, `${JSON.stringify(box)}\n`)
    })
    this.writing = next.catch(() => undefined)
    return next
  }

  /** Resolves once every queued write is on disk. */
  settled() {
    return this.writing
  }

  /** The id `name` resolves to in `project`: its own secret, else the global one. */
  resolve(name, project) {
    const own = project ? secretId(name, project) : null
    if (own && Object.hasOwn(this.secrets, own)) return own
    return Object.hasOwn(this.secrets, name) && this.secrets[name].project === null ? name : null
  }

  /** What an agent in `project` can use, its own secrets replacing global ones by name. */
  visible(project) {
    const byName = new Map()
    for (const [id, secret] of Object.entries(this.secrets)) {
      if (secret.project && secret.project.key !== project?.key) continue
      const current = byName.get(secret.name)
      if (!current || (secret.project && !current.project)) byName.set(secret.name, { id, ...secret })
    }
    return [...byName.values()]
      .map(({ id, name, project: owner, value }) => ({ id, name, project: owner, short: value.length < MIN_REDACT_LENGTH }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Every secret without its value, for the panel on the person's computer. */
  all() {
    return Object.values(this.secrets)
      .map(({ name, project, value, updatedAt }) => ({ name, project, short: value.length < MIN_REDACT_LENGTH, updatedAt }))
      .sort((a, b) => (a.project?.name ?? '').localeCompare(b.project?.name ?? '') || a.name.localeCompare(b.name))
  }

  valuesFor(project, wanted) {
    const values = {}
    const missing = []
    const names = wanted ?? this.visible(project).map((row) => row.name)
    for (const name of names) {
      const id = this.resolve(name, project)
      if (!id) missing.push(name)
      else values[name] = this.secrets[id].value
    }
    return { values, missing }
  }

  async set(name, project, value) {
    const id = secretId(name, project)
    const now = Date.now()
    const current = this.secrets[id]
    this.secrets[id] = { name, project, value, createdAt: current?.createdAt ?? now, updatedAt: now }
    await this.save()
    return id
  }

  async remove(name, project) {
    const id = secretId(name, project)
    if (!Object.hasOwn(this.secrets, id)) return false
    delete this.secrets[id]
    await this.save()
    return true
  }
}
