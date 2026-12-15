/**
 * Host half of the remote server manager.
 *
 * It owns the saved server registry (persisted on this machine), the SSH
 * connections it reuses, the credential records that hold passwords and private
 * keys, one authenticated HTTP route the sidebar page talks to, and the
 * model-facing `server_*` tools that let an Agent operate the servers.
 *
 * Secrets never enter this plugin's JSON state or any log: they live in the
 * Harness credential store, addressed as `remote-servers/<server id>`.
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  HostKeyMismatchError,
  execOnClient,
  messageOf,
  probeServer,
  connectServer,
  sshAvailability,
} from './ssh.js'

/** Package name used for the persisted state directory. */
const PACKAGE_NAME = 'dsh-remote-servers'
/** Pre-publish package name whose data directory is migrated on first launch. */
const LEGACY_PACKAGE_NAME = '@dsh-local/remote-servers'
/** Authenticated HTTP route shared with the browser half. */
const ROUTE_PATH = '/remote-servers-api'
/** Persisted state format version. */
const STATE_VERSION = 1
/** Credential scope under which server secrets are stored. */
const CREDENTIAL_SCOPE = 'remote-servers'
/** Largest number of saved servers. */
const MAX_SERVERS = 200
/** Largest accepted command, in characters. */
const MAX_COMMAND_CHARS = 20000
/** Largest accepted request body, in bytes (file uploads are base64-encoded). */
const MAX_REQUEST_BYTES = 12 * 1024 * 1024
/** Most bytes kept per output stream, for both the page and the tools. */
const MAX_OUTPUT_BYTES = 64 * 1024
/** Largest file the page may download through the route. */
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024
/** Largest file the page may upload through the route. */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
/** Largest file the agent tools read or write as text. */
const MAX_TOOL_FILE_BYTES = 64 * 1024
/** Largest shell replay buffer, in characters. */
const MAX_SHELL_BUFFER_CHARS = 512 * 1024
/** Milliseconds an idle shell session is kept open. */
const IDLE_SHELL_MS = 30 * 60 * 1000
/** Default command timeout, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30000
/** Largest accepted command timeout, in milliseconds. */
const MAX_TIMEOUT_MS = 600000
/** Smallest accepted command timeout, in milliseconds. */
const MIN_TIMEOUT_MS = 1000
/** Milliseconds an idle pooled connection is kept open. */
const IDLE_CONNECTION_MS = 180000
/** How often idle pooled connections are checked. */
const IDLE_SWEEP_MS = 60000
/** Default SSH port. */
const DEFAULT_SSH_PORT = 22

/**
 * The Connection service supplies the browser-trust fence; the Web server hosts
 * the route the page calls.
 */
export const inject = ['connection', 'webServer']

/**
 * Read a plain JSON object.
 * @param value - any value.
 * @returns whether the value is a non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @returns the DeepSeek Harness home directory. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return path.join(os.homedir(), '.dsh')
}

/** @returns this plugin's own data directory under the harness home. */
function pluginDataDir() {
  const safe = PACKAGE_NAME.replace(/[^A-Za-z0-9._-]+/gu, '_')
  return path.join(dshHome(), 'plugin-data', safe)
}

/** @returns the data directory of the pre-publish package name. */
function legacyPluginDataDir() {
  const safe = LEGACY_PACKAGE_NAME.replace(/[^A-Za-z0-9._-]+/gu, '_')
  return path.join(dshHome(), 'plugin-data', safe)
}

/** @returns the persisted server list file path. */
function stateFilePath() {
  return path.join(pluginDataDir(), 'servers.json')
}

/** @returns the pre-publish server list file path. */
function legacyStateFilePath() {
  return path.join(legacyPluginDataDir(), 'servers.json')
}

/** @returns the current timestamp, ISO form. */
function nowIso() {
  return new Date().toISOString()
}

/**
 * Require a non-empty trimmed string.
 * @param value - any value.
 * @param what - human name used in the failure message.
 * @returns the trimmed string.
 */
function requireText(value, what) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} is required`)
  return value.trim()
}

/**
 * Validate one auth method.
 * @param value - candidate value.
 * @returns the auth method.
 */
function requireAuth(value) {
  if (value !== 'password' && value !== 'key') throw new Error('auth must be "password" or "key"')
  return value
}

/**
 * Validate and normalize one port.
 * @param value - candidate value.
 * @returns the port.
 */
function requirePort(value) {
  const port = value === undefined || value === null || value === '' ? DEFAULT_SSH_PORT : Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be an integer between 1 and 65535')
  return port
}

/**
 * Clamp one command timeout.
 * @param value - candidate value.
 * @returns the clamped timeout in milliseconds.
 */
function clampTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_TIMEOUT_MS
  const milliseconds = Number(value)
  if (!Number.isFinite(milliseconds)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(milliseconds)))
}

/**
 * Validate one saved server record read from disk.
 * @param value - parsed JSON value.
 * @returns whether it has the required shape.
 */
function isServerRecord(value) {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.host === 'string' &&
    value.host !== '' &&
    typeof value.username === 'string' &&
    value.username !== ''
  )
}

/**
 * Read one persisted server list file.
 * @param file - absolute JSON file path.
 * @returns the saved records, or null when the file does not exist or is invalid.
 */
function readServerListFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    if (!isRecord(parsed) || !Array.isArray(parsed.servers)) return null
    return parsed.servers.filter(isServerRecord).map((record) => ({
      id: record.id,
      label: typeof record.label === 'string' && record.label !== '' ? record.label : `${record.username}@${record.host}`,
      host: record.host,
      port: Number.isInteger(record.port) ? record.port : DEFAULT_SSH_PORT,
      username: record.username,
      auth: record.auth === 'key' ? 'key' : 'password',
      keyPath: typeof record.keyPath === 'string' ? record.keyPath : '',
      hostKey: typeof record.hostKey === 'string' ? record.hostKey : '',
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : nowIso(),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : nowIso(),
    }))
  } catch {
    return null
  }
}

/**
 * Read the persisted server list, falling back to the pre-publish data
 * directory so installed plugins keep their saved servers after the update.
 * @returns the saved records and whether they came from the legacy location.
 */
function readPersistedRecords() {
  const locations = [stateFilePath(), legacyStateFilePath()]
  for (const [index, file] of locations.entries()) {
    const records = readServerListFile(file)
    if (records !== null) return { records, migrated: index > 0 }
  }
  return { records: [], migrated: false }
}

/**
 * Read a request body as UTF-8 text with a byte limit.
 * @param request - incoming HTTP request.
 * @returns the body text.
 */
async function readRequestBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
    total += bytes.byteLength
    if (total > MAX_REQUEST_BYTES) throw new Error('the request body is too large')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Clamp one integer option.
 * @param value - candidate value.
 * @param min - smallest accepted value.
 * @param max - largest accepted value.
 * @param fallback - value used when the input is not finite.
 * @returns the clamped integer.
 */
function clampInteger(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/**
 * Require one absolute remote POSIX path.
 * @param value - candidate value.
 * @param what - human name used in the failure message.
 * @returns the normalized absolute path.
 */
function requireRemotePath(value, what) {
  const text = requireText(value, what)
  if (!text.startsWith('/')) throw new Error(`${what} must be an absolute remote path`)
  const segments = text.split('/')
  if (segments.includes('..')) throw new Error(`${what} must not contain ".." path segments`)
  if (text === '/') return '/'
  return text.replace(/\/+$/u, '')
}

/**
 * Require one remote file or directory name.
 * @param value - candidate value.
 * @param what - human name used in the failure message.
 * @returns the single name.
 */
function requireRemoteName(value, what) {
  const name = requireText(value, what)
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`${what} must be a single file name`)
  }
  return name
}

/**
 * Parent directory of one remote path.
 * @param remotePath - absolute path.
 * @returns the parent, or null for the root.
 */
function remoteParentOf(remotePath) {
  if (remotePath === '/') return null
  const index = remotePath.lastIndexOf('/')
  return index <= 0 ? '/' : remotePath.slice(0, index)
}

/**
 * Final segment of one remote path.
 * @param remotePath - absolute path.
 * @returns the last path segment.
 */
function remoteBaseName(remotePath) {
  const index = remotePath.lastIndexOf('/')
  return index === -1 ? remotePath : remotePath.slice(index + 1)
}

/**
 * Run one SFTP callback API call as a promise.
 * @param target - SFTP instance.
 * @param method - method name.
 * @param args - positional arguments before the callback.
 * @returns the method result.
 */
function sftpCall(target, method, ...args) {
  return new Promise((resolve, reject) => {
    target[method](...args, (error, value) => {
      if (error) reject(new Error(messageOf(error)))
      else resolve(value)
    })
  })
}

/** Read one remote directory. */
const sftpReaddir = (sftp, remotePath) => sftpCall(sftp, 'readdir', remotePath)
/** Resolve one remote path. */
const sftpRealpath = (sftp, remotePath) => sftpCall(sftp, 'realpath', remotePath)
/** Stat one remote path. */
const sftpStat = (sftp, remotePath) => sftpCall(sftp, 'stat', remotePath)
/** Lstat one remote path. */
const sftpLstat = (sftp, remotePath) => sftpCall(sftp, 'lstat', remotePath)
/** Read one remote file. */
const sftpReadFile = (sftp, remotePath) => sftpCall(sftp, 'readFile', remotePath)
/** Write one remote file. */
const sftpWriteFile = (sftp, remotePath, data) => sftpCall(sftp, 'writeFile', remotePath, data)
/** Create one remote directory. */
const sftpMkdir = (sftp, remotePath) => sftpCall(sftp, 'mkdir', remotePath)
/** Remove one remote file. */
const sftpUnlink = (sftp, remotePath) => sftpCall(sftp, 'unlink', remotePath)
/** Remove one remote empty directory. */
const sftpRmdir = (sftp, remotePath) => sftpCall(sftp, 'rmdir', remotePath)
/** Rename one remote path. */
const sftpRename = (sftp, oldPath, newPath) => sftpCall(sftp, 'rename', oldPath, newPath)

/**
 * Classify one POSIX mode word into an entry kind.
 * @param mode - numeric mode, when known.
 * @returns the entry kind.
 */
function classifyMode(mode) {
  if (typeof mode !== 'number') return 'other'
  const kind = mode & 0o170000
  if (kind === 0o040000) return 'dir'
  if (kind === 0o120000) return 'link'
  if (kind === 0o100000) return 'file'
  return 'other'
}

/**
 * Convert one SFTP directory entry into the page-facing shape.
 * @param directory - the resolved parent path.
 * @param entry - one `readdir` result.
 * @returns the page-facing entry.
 */
function fileEntryOf(directory, entry) {
  const name = String(entry.filename ?? '')
  const mode = entry.attrs?.mode
  const type = classifyMode(mode)
  const size = type === 'dir' ? null : Number.isFinite(entry.attrs?.size) ? entry.attrs.size : null
  const mtime = Number.isFinite(entry.attrs?.mtime)
    ? new Date(entry.attrs.mtime * 1000).toISOString()
    : null
  return {
    name,
    path: directory === '/' ? `/${name}` : `${directory}/${name}`,
    type,
    size,
    mtime,
    mode: typeof mode === 'number' ? mode & 0o7777 : null,
  }
}

/**
 * Sort directory entries: directories first, then names.
 * @param left - first entry.
 * @param right - second entry.
 * @returns sort order.
 */
function compareFileEntries(left, right) {
  const leftRank = left.type === 'dir' ? 0 : 1
  const rightRank = right.type === 'dir' ? 0 : 1
  if (leftRank !== rightRank) return leftRank - rightRank
  return left.name.localeCompare(right.name)
}

/**
 * Register the remote server manager: the persisted registry, the reused SSH
 * connections, the agent tools, and the authenticated route the page calls.
 * @param ctx - the Host plugin context.
 */
export function apply(ctx) {
  const persisted = readPersistedRecords()
  /** @type {Map<string, object>} */
  const records = new Map()
  for (const record of persisted.records) records.set(record.id, record)

  /** @type {Map<string, { client: any, hostKey: string | undefined, lastUsedAt: number }>} */
  const connections = new Map()

  /** In-memory secret fallback when the profile has no credential service. */
  const memorySecrets = new Map()

  /** Last time each server was used, for the page's status line. */
  const lastUsed = new Map()

  /** Optional credential store; absent when the profile has no credential service. */
  const credentials = ctx.get('credentials')

  /**
   * Credential key for one server's secrets.
   * @param record - the server record.
   * @returns the `<scope>/<id>` key.
   */
  function credentialKeyOf(record) {
    return `${CREDENTIAL_SCOPE}/s${record.id.replaceAll('-', '')}`
  }

  /** Write the current registry atomically. */
  function persist() {
    const directory = pluginDataDir()
    const file = stateFilePath()
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const temporary = `${file}.${String(process.pid)}.tmp`
      fs.writeFileSync(
        temporary,
        JSON.stringify({ version: STATE_VERSION, servers: [...records.values()] }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      )
      fs.renameSync(temporary, file)
    } catch (error) {
      throw new Error(`failed to save the server list: ${messageOf(error)}`)
    }
  }

  // Move a registry written by the pre-publish package name into the published
  // data directory, so upgrading keeps the user's saved servers.
  if (persisted.migrated) {
    try {
      persist()
    } catch {
      /* the legacy registry keeps working from its old location */
    }
  }

  /**
   * Read one server's stored secrets.
   * @param record - the server record.
   * @returns the secret payload (possibly empty).
   */
  async function readSecrets(record) {
    let stored
    if (credentials !== undefined) {
      try {
        const recordValue = await credentials.readRecord(credentialKeyOf(record))
        if (recordValue?.kind === 'grant' && isRecord(recordValue.payload)) stored = recordValue.payload
      } catch {
        /* fall through to the in-memory copy */
      }
    }
    const merged = { ...(memorySecrets.get(record.id) ?? {}), ...(stored ?? {}) }
    return merged
  }

  /**
   * Persist one server's secrets, preferring the credential store.
   * @param record - the server record.
   * @param secrets - the secret payload to store.
   */
  async function writeSecrets(record, secrets) {
    const payload = {}
    if (typeof secrets.password === 'string' && secrets.password !== '') payload.password = secrets.password
    if (typeof secrets.passphrase === 'string' && secrets.passphrase !== '') payload.passphrase = secrets.passphrase
    if (typeof secrets.privateKey === 'string' && secrets.privateKey.trim() !== '') payload.privateKey = secrets.privateKey
    if (Object.keys(payload).length === 0) {
      memorySecrets.delete(record.id)
      if (credentials !== undefined) await credentials.deleteRecord(credentialKeyOf(record)).catch(() => {})
      return
    }
    memorySecrets.set(record.id, payload)
    if (credentials !== undefined) {
      await credentials
        .modifyRecord(credentialKeyOf(record), async () => ({ kind: 'grant', payload }))
        .catch(() => {})
    }
  }

  /**
   * Describe one saved server for the page and the tools; never includes secrets.
   * @param record - stored server record.
   * @returns its safe summary.
   */
  function summarize(record) {
    return {
      id: record.id,
      label: record.label,
      host: record.host,
      port: record.port,
      username: record.username,
      auth: record.auth,
      keyPath: record.keyPath === '' ? null : record.keyPath,
      hostKey: record.hostKey === '' ? null : record.hostKey,
      connected: connections.has(record.id),
      lastUsedAt: lastUsed.get(record.id) ?? null,
      createdAt: record.createdAt,
    }
  }

  /**
   * Find one server by id or exact (case-insensitive) label.
   * @param value - id or label.
   * @returns the record.
   */
  function resolveServer(value) {
    const text = requireText(value, 'server')
    const byId = records.get(text)
    if (byId !== undefined) return byId
    const lowered = text.toLowerCase()
    const byLabel = [...records.values()].find((record) => record.label.toLowerCase() === lowered)
    if (byLabel !== undefined) return byLabel
    throw new Error(`unknown server: ${text}. Call server_list to list the saved servers.`)
  }

  /**
   * Close and forget one pooled connection.
   * @param id - server id.
   */
  function dropConnection(id) {
    const entry = connections.get(id)
    if (entry === undefined) return
    connections.delete(id)
    try {
      entry.client.end()
    } catch {
      /* the connection may already be gone */
    }
  }

  /**
   * Return the reused connection for one server, connecting when needed.
   * @param record - the server record.
   * @returns the pooled connection entry.
   */
  async function ensureConnection(record) {
    const existing = connections.get(record.id)
    if (existing !== undefined) {
      existing.lastUsedAt = Date.now()
      lastUsed.set(record.id, nowIso())
      return existing
    }
    const secrets = await readSecrets(record)
    const { client, hostKey } = await connectServer(record, secrets, { readyTimeout: 15000 })
    const entry = { client, hostKey, lastUsedAt: Date.now() }
    connections.set(record.id, entry)
    lastUsed.set(record.id, nowIso())
    if (typeof hostKey === 'string' && hostKey !== '' && record.hostKey !== hostKey) {
      record.hostKey = hostKey
      record.updatedAt = nowIso()
      persist()
    }
    client.once('close', () => {
      closeShellsOfServer(record.id, 'the SSH connection closed')
      if (connections.get(record.id) === entry) connections.delete(record.id)
    })
    client.on('error', () => {
      closeShellsOfServer(record.id, 'the SSH connection failed')
      if (connections.get(record.id) === entry) dropConnection(record.id)
    })
    return entry
  }

  /**
   * Run one command through the pooled connection.
   * @param record - the server record.
   * @param command - shell command line.
   * @param options - timeout and pseudo-terminal flag.
   * @returns the exec result.
   */
  async function runOnServer(record, command, options = {}) {
    const line = requireText(command, 'command')
    if (line.length > MAX_COMMAND_CHARS) throw new Error(`the command exceeds ${String(MAX_COMMAND_CHARS)} characters`)
    const timeoutMs = clampTimeout(options.timeoutMs)
    const entry = await ensureConnection(record)
    try {
      const result = await execOnClient(entry.client, line, {
        timeoutMs,
        maxBytes: MAX_OUTPUT_BYTES,
        pty: options.pty === true,
      })
      entry.lastUsedAt = Date.now()
      lastUsed.set(record.id, nowIso())
      return result
    } catch (error) {
      dropConnection(record.id)
      throw error
    }
  }

  /**
   * Connect, probe the server, and pin its host key.
   * @param record - the server record.
   * @returns the probe result including the announced fingerprint.
   */
  async function probe(record) {
    const secrets = await readSecrets(record)
    const result = await probeServer(record, secrets, { timeoutMs: 20000 })
    if (typeof result.hostKey === 'string' && result.hostKey !== '' && record.hostKey !== result.hostKey) {
      record.hostKey = result.hostKey
      record.updatedAt = nowIso()
      persist()
    }
    lastUsed.set(record.id, nowIso())
    return result
  }

  /** Live interactive shells keyed by shell id. */
  const shells = new Map()

  /** Server selected by the composer picker, one server per Session. */
  const pickerSelections = new Map()

  /**
   * Summarize the server one Session selected in the composer picker.
   * @param sessionId - Session id.
   * @returns its safe summary, or null when nothing is selected.
   */
  function pickedServerFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const serverId = pickerSelections.get(sessionId)
    if (serverId === undefined) return null
    const record = records.get(serverId)
    if (record === undefined) {
      pickerSelections.delete(sessionId)
      return null
    }
    return summarize(record)
  }

  /**
   * Resolve the server a tool call targets: the explicit argument first, then
   * the composer picker selection of the calling Session.
   * @param args - tool arguments.
   * @param exec - tool execution context carrying the calling Agent.
   * @returns the server record.
   */
  function resolveToolServer(args, exec) {
    const explicit = typeof args?.server === 'string' ? args.server.trim() : ''
    if (explicit !== '') return resolveServer(explicit)
    const sessionId = exec?.agent === undefined || exec?.agent === null ? undefined : String(exec.agent.id)
    const serverId = sessionId === undefined ? undefined : pickerSelections.get(sessionId)
    const record = serverId === undefined ? undefined : records.get(serverId)
    if (record === undefined) {
      throw new Error(
        'no server is selected for this Session; ask the user to choose one with the composer server picker, or pass "server" explicitly',
      )
    }
    return record
  }

  /**
   * Forget every composer picker selection that points at one server.
   * @param serverId - the removed server id.
   */
  function forgetPickerSelections(serverId) {
    for (const [sessionId, selected] of [...pickerSelections.entries()]) {
      if (selected === serverId) pickerSelections.delete(sessionId)
    }
  }

  /**
   * Close one shell and tell every stream subscriber why it ended.
   * @param shell - the shell session.
   * @param exitCode - remote exit code, when known.
   * @param signal - remote signal, when known.
   * @param errorMessage - transport failure message, when known.
   */
  function closeShell(shell, exitCode, signal, errorMessage) {
    if (shell.closed) return
    shell.closed = true
    shell.exitCode = typeof exitCode === 'number' ? exitCode : null
    shell.signal = typeof signal === 'string' ? signal : null
    shell.errorMessage = typeof errorMessage === 'string' ? errorMessage : null
    const frame =
      shell.errorMessage !== null
        ? { type: 'error', message: shell.errorMessage }
        : { type: 'exit', exitCode: shell.exitCode, signal: shell.signal }
    for (const subscriber of [...shell.subscribers]) {
      try {
        subscriber.write(frame)
        subscriber.end()
      } catch {
        /* the page may already be gone */
      }
    }
    shell.subscribers.clear()
    shells.delete(shell.shellId)
    try {
      shell.channel.close()
    } catch {
      /* the channel may already be gone */
    }
  }

  /**
   * Close every shell belonging to one server.
   * @param serverId - the server id.
   * @param reason - why the shells end.
   */
  function closeShellsOfServer(serverId, reason) {
    for (const shell of [...shells.values()]) {
      if (shell.serverId === serverId) closeShell(shell, null, null, reason)
    }
  }

  /**
   * Resolve one live shell session.
   * @param value - shell id.
   * @returns the shell session.
   */
  function shellOf(value) {
    const shellId = requireText(value, 'shellId')
    const shell = shells.get(shellId)
    if (shell === undefined) throw new Error('the shell session is no longer running; start a new one')
    return shell
  }

  /**
   * Open one interactive PTY shell on a saved server.
   * @param record - the server record.
   * @param options - requested terminal size.
   * @returns the shell session.
   */
  async function startShell(record, options) {
    const cols = clampInteger(options?.cols, 40, 300, 120)
    const rows = clampInteger(options?.rows, 8, 100, 30)
    const entry = await ensureConnection(record)
    const channel = await new Promise((resolve, reject) => {
      entry.client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
        if (error) reject(new Error(messageOf(error)))
        else resolve(stream)
      })
    })
    const shell = {
      shellId: `sh-${randomUUID().split('-')[0]}`,
      serverId: record.id,
      channel,
      decoder: new StringDecoder('utf8'),
      buffer: '',
      truncated: false,
      closed: false,
      exitCode: null,
      signal: null,
      errorMessage: null,
      subscribers: new Set(),
      cols,
      rows,
      startedAt: Date.now(),
      lastUsedAt: Date.now(),
    }
    shells.set(shell.shellId, shell)
    const emit = (text) => {
      if (text === '') return
      shell.buffer += text
      if (shell.buffer.length > MAX_SHELL_BUFFER_CHARS) {
        const cutAt = shell.buffer.length - MAX_SHELL_BUFFER_CHARS
        const newline = shell.buffer.indexOf('\n', cutAt)
        shell.buffer = shell.buffer.slice(newline === -1 ? shell.buffer.length : newline + 1)
        shell.truncated = true
      }
      for (const subscriber of [...shell.subscribers]) {
        try {
          subscriber.write({ type: 'output', data: text })
        } catch {
          /* the page may already be gone */
        }
      }
    }
    channel.on('data', (chunk) => {
      shell.lastUsedAt = Date.now()
      emit(shell.decoder.write(chunk))
    })
    channel.on('exit', (code, signal) => {
      shell.exitCode = typeof code === 'number' ? code : null
      shell.signal = typeof signal === 'string' ? signal : null
    })
    channel.on('close', () => closeShell(shell, shell.exitCode, shell.signal))
    channel.on('error', (error) => closeShell(shell, shell.exitCode, shell.signal, messageOf(error)))
    return shell
  }

  /**
   * Stream one shell's output as newline-delimited JSON frames.
   * @param payload - request payload carrying the shell id.
   * @param response - the HTTP response to stream into.
   */
  function streamShell(payload, response) {
    response.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    })
    const writeFrame = (frame) => {
      if (!response.writableEnded) response.write(`${JSON.stringify(frame)}\n`)
    }
    const shell = shells.get(String(isRecord(payload) ? payload.shellId : ''))
    if (shell === undefined) {
      writeFrame({ type: 'error', message: 'the shell session is no longer running' })
      response.end()
      return
    }
    if (shell.truncated) writeFrame({ type: 'output', data: '\r\n[earlier output truncated]\r\n' })
    if (shell.buffer !== '') writeFrame({ type: 'output', data: shell.buffer })
    if (shell.closed) {
      writeFrame(
        shell.errorMessage !== null
          ? { type: 'error', message: shell.errorMessage }
          : { type: 'exit', exitCode: shell.exitCode, signal: shell.signal },
      )
      response.end()
      return
    }
    const subscriber = {
      write: writeFrame,
      end: () => {
        if (!response.writableEnded) response.end()
      },
    }
    shell.subscribers.add(subscriber)
    const heartbeat = setInterval(() => {
      if (!response.writableEnded) response.write('\n')
    }, 15000)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
    const cleanup = () => {
      clearInterval(heartbeat)
      shell.subscribers.delete(subscriber)
    }
    response.on('close', cleanup)
    response.on('error', cleanup)
  }

  /**
   * Run one callback against an SFTP channel of the pooled connection.
   * @param record - the server record.
   * @param work - callback receiving the SFTP instance.
   * @returns the callback result.
   */
  async function withSftp(record, work) {
    const entry = await ensureConnection(record)
    const sftp = await new Promise((resolve, reject) => {
      entry.client.sftp((error, instance) => {
        if (error) reject(new Error(messageOf(error)))
        else resolve(instance)
      })
    })
    try {
      return await work(sftp)
    } finally {
      try {
        sftp.end()
      } catch {
        /* the channel may already be gone */
      }
    }
  }

  /**
   * List one remote directory.
   * @param record - the server record.
   * @param payload - `{ path? }`.
   * @returns the resolved directory and its entries.
   */
  async function listFiles(record, payload) {
    return withSftp(record, async (sftp) => {
      const home = await sftpRealpath(sftp, '.')
      const requested =
        isRecord(payload) && typeof payload.path === 'string' && payload.path.trim() !== ''
          ? requireRemotePath(payload.path, 'path')
          : home
      const resolved = await sftpRealpath(sftp, requested).catch((error) => {
        throw new Error(`cannot open ${requested}: ${messageOf(error)}`)
      })
      const rawEntries = await sftpReaddir(sftp, resolved).catch((error) => {
        throw new Error(`cannot list ${resolved}: ${messageOf(error)}`)
      })
      const entries = rawEntries
        .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
        .map((entry) => fileEntryOf(resolved, entry))
        .sort(compareFileEntries)
      return { path: resolved, parent: remoteParentOf(resolved), home, entries }
    })
  }

  /**
   * Read one remote file for the page as base64.
   * @param record - the server record.
   * @param payload - `{ path }`.
   * @returns name, size, and base64 content.
   */
  async function downloadFile(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    return withSftp(record, async (sftp) => {
      const stats = await sftpStat(sftp, remotePath).catch((error) => {
        throw new Error(`cannot read ${remotePath}: ${messageOf(error)}`)
      })
      if (typeof stats.size === 'number' && stats.size > MAX_DOWNLOAD_BYTES) {
        throw new Error(
          `the file is ${String(stats.size)} bytes; the page download limit is ${String(MAX_DOWNLOAD_BYTES)} bytes`,
        )
      }
      const content = await sftpReadFile(sftp, remotePath).catch((error) => {
        throw new Error(`cannot read ${remotePath}: ${messageOf(error)}`)
      })
      if (content.length > MAX_DOWNLOAD_BYTES) {
        throw new Error(`the file exceeds the ${String(MAX_DOWNLOAD_BYTES)}-byte page download limit`)
      }
      return {
        name: remoteBaseName(remotePath),
        size: content.length,
        contentBase64: Buffer.from(content).toString('base64'),
      }
    })
  }

  /**
   * Read one remote file for the agent as UTF-8 text.
   * @param record - the server record.
   * @param payload - `{ path }`.
   * @returns path, size, and text content.
   */
  async function readFileText(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    return withSftp(record, async (sftp) => {
      const stats = await sftpStat(sftp, remotePath).catch((error) => {
        throw new Error(`cannot read ${remotePath}: ${messageOf(error)}`)
      })
      if (classifyMode(stats.mode) === 'dir') throw new Error(`${remotePath} is a directory; use action list`)
      if (typeof stats.size === 'number' && stats.size > MAX_TOOL_FILE_BYTES) {
        throw new Error(
          `the file is ${String(stats.size)} bytes; the tool reads at most ${String(MAX_TOOL_FILE_BYTES)} bytes. Use server_exec with head/tail for larger files`,
        )
      }
      const content = await sftpReadFile(sftp, remotePath)
      return { path: remotePath, name: remoteBaseName(remotePath), size: content.length, content: content.toString('utf8') }
    })
  }

  /**
   * Write one remote file from base64.
   * @param record - the server record.
   * @param payload - `{ path, name, contentBase64 }`.
   * @returns the written path and size.
   */
  async function uploadFile(record, payload) {
    const directory = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    const name = requireRemoteName(isRecord(payload) ? payload.name : undefined, 'name')
    const base64 = isRecord(payload) && typeof payload.contentBase64 === 'string' ? payload.contentBase64 : ''
    if (base64 === '') throw new Error('contentBase64 is required')
    const data = Buffer.from(base64, 'base64')
    if (data.length > MAX_UPLOAD_BYTES) {
      throw new Error(`the file exceeds the ${String(MAX_UPLOAD_BYTES)}-byte upload limit`)
    }
    const target = directory === '/' ? `/${name}` : `${directory}/${name}`
    await withSftp(record, async (sftp) => {
      await sftpWriteFile(sftp, target, data)
    })
    return { path: target, size: data.length }
  }

  /**
   * Write one remote file from UTF-8 text for the agent.
   * @param record - the server record.
   * @param payload - `{ path, content }`.
   * @returns the written path and size.
   */
  async function writeFileText(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    const content = isRecord(payload) && typeof payload.content === 'string' ? payload.content : ''
    const data = Buffer.from(content, 'utf8')
    if (data.length > MAX_TOOL_FILE_BYTES) {
      throw new Error(`the content exceeds the ${String(MAX_TOOL_FILE_BYTES)}-byte tool write limit`)
    }
    await withSftp(record, async (sftp) => {
      await sftpWriteFile(sftp, remotePath, data)
    })
    return { path: remotePath, size: data.length }
  }

  /**
   * Create one remote directory.
   * @param record - the server record.
   * @param payload - `{ path }`.
   * @returns the created path.
   */
  async function makeDirectory(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    await withSftp(record, async (sftp) => {
      await sftpMkdir(sftp, remotePath)
    })
    return { path: remotePath }
  }

  /**
   * Rename one remote entry within its directory.
   * @param record - the server record.
   * @param payload - `{ path, newName }`.
   * @returns the new path.
   */
  async function renameEntry(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    const newName = requireRemoteName(isRecord(payload) ? payload.newName : undefined, 'newName')
    const parent = remoteParentOf(remotePath)
    const target = parent === null || parent === '/' ? `/${newName}` : `${parent}/${newName}`
    await withSftp(record, async (sftp) => {
      await sftpRename(sftp, remotePath, target)
    })
    return { path: target }
  }

  /**
   * Delete one remote entry.
   * @param record - the server record.
   * @param payload - `{ path, type? }`.
   * @returns the removal acknowledgement.
   */
  async function deleteEntry(record, payload) {
    const remotePath = requireRemotePath(isRecord(payload) ? payload.path : undefined, 'path')
    if (remotePath === '/') throw new Error('the remote root directory cannot be deleted')
    const declaredType = isRecord(payload) && typeof payload.type === 'string' ? payload.type : ''
    await withSftp(record, async (sftp) => {
      let type = declaredType
      if (type !== 'dir' && type !== 'file' && type !== 'link' && type !== 'other') {
        const stats = await sftpLstat(sftp, remotePath).catch((error) => {
          throw new Error(`cannot inspect ${remotePath}: ${messageOf(error)}`)
        })
        type = classifyMode(stats.mode)
      }
      if (type === 'dir') await sftpRmdir(sftp, remotePath)
      else await sftpUnlink(sftp, remotePath)
    })
    return { removed: true }
  }

  /**
   * Validate one `add` payload and build a record plus its secrets.
   * @param payload - the request or tool arguments.
   * @returns the record and secret payload to store.
   */
  function buildServer(payload) {
    if (!isRecord(payload)) throw new Error('a server description is required')
    if (records.size >= MAX_SERVERS) throw new Error(`at most ${String(MAX_SERVERS)} servers can be saved`)
    const host = requireText(payload.host, 'host')
    if (host.includes(' ') || host.includes('/')) throw new Error('host must be a hostname or IP address without spaces or slashes')
    const username = requireText(payload.username, 'username')
    if (username.includes(' ')) throw new Error('username must not contain spaces')
    const port = requirePort(payload.port)
    const auth = requireAuth(payload.auth)
    const label =
      typeof payload.label === 'string' && payload.label.trim() !== ''
        ? payload.label.trim()
        : `${username}@${host}`
    const keyPath = auth === 'key' && typeof payload.keyPath === 'string' ? payload.keyPath.trim() : ''
    const privateKey = auth === 'key' && typeof payload.privateKey === 'string' ? payload.privateKey.trim() : ''
    const password = auth === 'password' && typeof payload.password === 'string' ? payload.password : ''
    const passphrase = auth === 'key' && typeof payload.passphrase === 'string' ? payload.passphrase : ''
    if (auth === 'password' && password === '') throw new Error('a password is required for password authentication')
    if (auth === 'key' && keyPath === '' && privateKey === '') {
      throw new Error('a private key path or private key text is required for key authentication')
    }
    const timestamp = nowIso()
    return {
      record: {
        id: `srv-${randomUUID().split('-')[0]}`,
        label,
        host,
        port,
        username,
        auth,
        keyPath,
        hostKey: '',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      secrets: { password, passphrase, privateKey },
    }
  }

  /** Browser-facing operations; each returns a JSON value or throws. */
  const operations = {}

  operations.state = async () => ({
    servers: [...records.values()].map(summarize),
    ssh: await sshAvailability(),
  })

  operations.selected = async (payload) => {
    const sessionId = requireText(isRecord(payload) ? payload.sessionId : undefined, 'a session id')
    return { selection: pickedServerFor(sessionId) }
  }

  operations.select = async (payload) => {
    const sessionId = requireText(isRecord(payload) ? payload.sessionId : undefined, 'a session id')
    const serverId = isRecord(payload) && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (serverId === '') {
      pickerSelections.delete(sessionId)
      return { selection: null }
    }
    const record = records.get(serverId)
    if (record === undefined) throw new Error('unknown server')
    pickerSelections.set(sessionId, serverId)
    return { selection: summarize(record) }
  }

  operations.add = async (payload) => {
    const { record, secrets } = buildServer(payload)
    records.set(record.id, record)
    persist()
    await writeSecrets(record, secrets)
    return { server: summarize(record) }
  }

  operations.remove = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    closeShellsOfServer(record.id, 'the server was removed')
    dropConnection(record.id)
    records.delete(record.id)
    forgetPickerSelections(record.id)
    persist()
    if (credentials !== undefined) await credentials.deleteRecord(credentialKeyOf(record)).catch(() => {})
    memorySecrets.delete(record.id)
    lastUsed.delete(record.id)
    return { removed: true }
  }

  operations.test = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    const result = await probe(record)
    return {
      hostKey: result.hostKey ?? null,
      latencyMs: result.durationMs,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
    }
  }

  operations.exec = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    const command = isRecord(payload) ? payload.command : undefined
    return runOnServer(record, command, {
      timeoutMs: isRecord(payload) ? payload.timeoutMs : undefined,
      pty: isRecord(payload) ? payload.pty === true : false,
    })
  }

  operations.disconnect = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    closeShellsOfServer(record.id, 'the connection was closed from the page')
    dropConnection(record.id)
    return { disconnected: true }
  }

  operations.shellStart = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    const shell = await startShell(record, payload)
    return { shellId: shell.shellId, host: record.host, username: record.username }
  }

  operations.shellInput = async (payload) => {
    const shell = shellOf(isRecord(payload) ? payload.shellId : undefined)
    const data = isRecord(payload) && typeof payload.data === 'string' ? payload.data : ''
    if (shell.closed) throw new Error('the shell session has closed')
    if (data !== '') {
      shell.channel.write(data)
      shell.lastUsedAt = Date.now()
    }
    return { written: true }
  }

  operations.shellResize = async (payload) => {
    const shell = shellOf(isRecord(payload) ? payload.shellId : undefined)
    const cols = clampInteger(isRecord(payload) ? payload.cols : undefined, 40, 300, shell.cols)
    const rows = clampInteger(isRecord(payload) ? payload.rows : undefined, 8, 100, shell.rows)
    if (cols !== shell.cols || rows !== shell.rows) {
      shell.channel.setWindow(rows, cols, 0, 0)
      shell.cols = cols
      shell.rows = rows
      shell.lastUsedAt = Date.now()
    }
    return { resized: true }
  }

  operations.shellClose = async (payload) => {
    const shell = shellOf(isRecord(payload) ? payload.shellId : undefined)
    closeShell(shell, shell.exitCode, shell.signal)
    return { closed: true }
  }

  operations.files = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return listFiles(record, payload)
  }

  operations.fileDownload = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return downloadFile(record, payload)
  }

  operations.fileUpload = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return uploadFile(record, payload)
  }

  operations.fileMkdir = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return makeDirectory(record, payload)
  }

  operations.fileRename = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return renameEntry(record, payload)
  }

  operations.fileDelete = async (payload) => {
    const record = resolveServer(isRecord(payload) ? payload.id : undefined)
    return deleteEntry(record, payload)
  }

  /**
   * Handle one request on the browser-facing route.
   * @param request - incoming HTTP request.
   * @param response - HTTP response to fill.
   */
  async function handleRequest(request, response) {
    const reply = (status, envelope) => {
      if (response.headersSent) return
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(envelope))
    }
    try {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) {
        response.writeHead(rejection)
        response.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (request.method !== 'POST') {
        reply(405, { ok: false, error: { message: 'only POST is supported' } })
        return
      }
      let envelope
      try {
        envelope = JSON.parse(await readRequestBody(request))
      } catch (error) {
        reply(400, { ok: false, error: { message: `invalid request body: ${messageOf(error)}` } })
        return
      }
      if (!isRecord(envelope) || typeof envelope.endpoint !== 'string') {
        reply(400, { ok: false, error: { message: 'an endpoint name is required' } })
        return
      }
      if (envelope.endpoint === 'shellStream') {
        streamShell(envelope.payload, response)
        return
      }
      const operation = operations[envelope.endpoint]
      if (typeof operation !== 'function') {
        reply(404, { ok: false, error: { message: `unknown operation: ${envelope.endpoint}` } })
        return
      }
      try {
        const value = await operation(envelope.payload)
        reply(200, { ok: true, value })
      } catch (error) {
        reply(400, { ok: false, error: { message: messageOf(error) } })
      }
    } catch (error) {
      try {
        reply(500, { ok: false, error: { message: messageOf(error) } })
      } catch {
        response.destroy()
      }
    }
  }

  /**
   * Register the model-facing SSH tools that make this plugin the Agent's
   * remote-server CLI, plus the prompt note that points at them.
   */
  const toolsService = ctx.get('tools')
  if (toolsService !== undefined) {
    const renderJson = (args, value) => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
    ]
    const output = { schema: { type: 'object', additionalProperties: true }, render: renderJson }
    const serverRef = (record) => ({
      id: record.id,
      label: record.label,
      host: record.host,
      port: record.port,
      username: record.username,
      auth: record.auth,
    })
    const withServer = (record, result) => ({
      server: serverRef(record),
      ...result,
      ...(result.truncated === true
        ? { note: `output was cut at ${String(MAX_OUTPUT_BYTES)} bytes per stream; run a narrower command (for example tail -n 100) to see more` }
        : {}),
      ...(result.timedOut === true ? { note: 'the command was interrupted after the timeout; use a larger timeoutMs for long-running operations' } : {}),
    })

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_list',
          description:
            'List the remote servers saved in the Remote servers plugin (SSH access), with ids, targets, and whether each SSH connection is currently open. Also shows the server the user picked for this Session in the composer server picker; server_exec/server_files default to it when "server" is omitted.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output,
          async execute(args, exec) {
            const ssh = await sshAvailability()
            const sessionId = exec?.agent === undefined || exec?.agent === null ? undefined : String(exec.agent.id)
            return {
              ssh,
              selected: pickedServerFor(sessionId),
              servers: [...records.values()].map(summarize),
            }
          },
        }),
      'remote-servers: server_list tool',
    )

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_exec',
          description:
            'Run one shell command on a saved remote server over SSH and return its exit code, stdout, and stderr. "server" defaults to the server the user selected for this Session in the composer server picker. Use it for real operations such as systemctl, docker, journalctl, or package managers. Output is bounded and long commands are interrupted at timeoutMs; prefer targeted commands and pipes such as `tail -n 100`. Commands run without a pseudo-terminal unless pty is true. Confirm destructive commands with the user first.',
          parameters: {
            type: 'object',
            properties: {
              server: {
                type: 'string',
                description: 'Server id or exact label. Omit to use the composer picker selection.',
              },
              command: { type: 'string', description: 'Shell command line to run on the remote server.' },
              timeoutMs: {
                type: 'integer',
                description: `Milliseconds before the command is interrupted (default ${String(DEFAULT_TIMEOUT_MS)}, max ${String(MAX_TIMEOUT_MS)}).`,
              },
              pty: {
                type: 'boolean',
                description: 'Allocate a pseudo-terminal (default false). Set true only for commands that require a TTY; output then merges stderr.',
              },
            },
            required: ['command'],
            additionalProperties: false,
          },
          output,
          async execute(args, exec) {
            const record = resolveToolServer(args, exec)
            const result = await runOnServer(record, args?.command, {
              timeoutMs: args?.timeoutMs,
              pty: args?.pty === true,
            })
            return withServer(record, result)
          },
        }),
      'remote-servers: server_exec tool',
    )

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_test',
          description:
            'Connect to a saved remote server over SSH and report whoami/hostname, latency, and the pinned host-key fingerprint. "server" defaults to the composer picker selection. Use it to check reachability and credentials before running commands.',
          parameters: {
            type: 'object',
            properties: {
              server: {
                type: 'string',
                description: 'Server id or exact label. Omit to use the composer picker selection.',
              },
            },
            additionalProperties: false,
          },
          output,
          async execute(args, exec) {
            const record = resolveToolServer(args, exec)
            const result = await probe(record)
            return {
              server: serverRef(record),
              hostKey: result.hostKey ?? null,
              latencyMs: result.durationMs,
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
              truncated: result.truncated,
            }
          },
        }),
      'remote-servers: server_test tool',
    )

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_add',
          description:
            'Save a new remote server for SSH access, including its credentials, in the Remote servers plugin. The user normally adds servers with the + button in the Remote servers sidebar page; use this tool only for automation, and never repeat secrets back into the conversation.',
          parameters: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Display name; defaults to "username@host".' },
              host: { type: 'string', description: 'Hostname or IP address.' },
              port: { type: 'integer', description: 'SSH port (default 22).' },
              username: { type: 'string', description: 'SSH login user.' },
              auth: { type: 'string', enum: ['password', 'key'], description: 'Authentication method.' },
              password: { type: 'string', description: 'SSH password; required when auth is "password".' },
              keyPath: { type: 'string', description: 'Absolute path to an OpenSSH private key on this machine when auth is "key".' },
              privateKey: { type: 'string', description: 'Pasted OpenSSH private key text when auth is "key" (takes precedence over keyPath).' },
              passphrase: { type: 'string', description: 'Passphrase for an encrypted private key.' },
            },
            required: ['host', 'username', 'auth'],
            additionalProperties: false,
          },
          output,
          async execute(args) {
            const { record, secrets } = buildServer(args)
            records.set(record.id, record)
            persist()
            await writeSecrets(record, secrets)
            return { server: summarize(record) }
          },
        }),
      'remote-servers: server_add tool',
    )

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_remove',
          description:
            'Remove a saved remote server and its stored credentials from the Remote servers plugin. Ask the user before removing a server.',
          parameters: {
            type: 'object',
            properties: {
              server: { type: 'string', description: 'Server id or exact label.' },
            },
            required: ['server'],
            additionalProperties: false,
          },
          output,
          async execute(args) {
            const record = resolveServer(args?.server)
            closeShellsOfServer(record.id, 'the server was removed')
            dropConnection(record.id)
            records.delete(record.id)
            forgetPickerSelections(record.id)
            persist()
            if (credentials !== undefined) await credentials.deleteRecord(credentialKeyOf(record)).catch(() => {})
            memorySecrets.delete(record.id)
            lastUsed.delete(record.id)
            return { removed: serverRef(record) }
          },
        }),
      'remote-servers: server_remove tool',
    )

    ctx.effect(
      () =>
        toolsService.register({
          name: 'server_files',
          description:
            'Browse and modify files on a saved remote server over SFTP. "server" defaults to the composer picker selection. Actions: list (directory entries with type/size/mtime), read (one text file up to 64 KiB), write (UTF-8 text to an absolute file path, overwriting it), mkdir (create one directory), rename (new single file name in the same directory), delete (file, symlink, or empty directory). Confirm destructive actions with the user first.',
          parameters: {
            type: 'object',
            properties: {
              server: {
                type: 'string',
                description: 'Server id or exact label. Omit to use the composer picker selection.',
              },
              action: {
                type: 'string',
                enum: ['list', 'read', 'write', 'mkdir', 'rename', 'delete'],
                description: 'What to do with the path.',
              },
              path: {
                type: 'string',
                description:
                  'Absolute remote path: a directory for list, the file or directory for read/write/delete, the new directory for mkdir, or the existing entry for rename.',
              },
              content: { type: 'string', description: 'write only: UTF-8 text content (max 64 KiB).' },
              newName: { type: 'string', description: 'rename only: the new single file name in the same directory.' },
            },
            required: ['action', 'path'],
            additionalProperties: false,
          },
          output,
          async execute(args, exec) {
            const record = resolveToolServer(args, exec)
            const action = typeof args?.action === 'string' ? args.action : ''
            if (action === 'list') return { server: serverRef(record), ...(await listFiles(record, args)) }
            if (action === 'read') return { server: serverRef(record), ...(await readFileText(record, args)) }
            if (action === 'write') return { server: serverRef(record), ...(await writeFileText(record, args)) }
            if (action === 'mkdir') return { server: serverRef(record), ...(await makeDirectory(record, args)) }
            if (action === 'rename') return { server: serverRef(record), ...(await renameEntry(record, args)) }
            if (action === 'delete') return { server: serverRef(record), ...(await deleteEntry(record, args)) }
            throw new Error(`unknown action: ${action}`)
          },
        }),
      'remote-servers: server_files tool',
    )
  }

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    ctx.effect(
      () =>
        systemPrompt.section({
          name: 'remote-servers',
          order: 32,
          text:
            'A Remote servers plugin gives the user SSH access to saved remote servers. Tools: server_list (saved servers, the composer picker selection, and connection state), server_exec (run one shell command over SSH; returns exit code, stdout, stderr), server_test (check connectivity, credentials, and pinned host key), server_files (SFTP actions list/read/write/mkdir/rename/delete with 64 KiB text limits), server_add and server_remove (inventory changes; ask before removing). The user pins the target for this Session with the composer server picker (the small server control left of the composer); server_exec, server_test and server_files use that selection when "server" is omitted, so prefer omitting it. The Remote servers sidebar page also has an interactive terminal and an SFTP file browser for the user. Use server_exec for real operations such as systemctl, docker, journalctl, or package managers; confirm destructive commands and file operations with the user first.',
        }),
      'remote-servers: system prompt',
    )
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PATH,
        handler: (request, response) => {
          void handleRequest(request, response)
        },
      }),
    `remote-servers: ${ROUTE_PATH} route`,
  )

  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const [id, entry] of [...connections.entries()]) {
        if (now - entry.lastUsedAt > IDLE_CONNECTION_MS) {
          dropConnection(id)
        }
      }
      for (const shell of [...shells.values()]) {
        if (now - shell.lastUsedAt > IDLE_SHELL_MS) {
          closeShell(shell, shell.exitCode, shell.signal)
        }
      }
    }, IDLE_SWEEP_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      clearInterval(timer)
    }
  }, 'remote-servers: idle connection sweep')

  ctx.effect(
    () => () => {
      for (const shell of [...shells.values()]) closeShell(shell, shell.exitCode, shell.signal)
      for (const id of [...connections.keys()]) dropConnection(id)
    },
    'remote-servers: open connections',
  )
}
