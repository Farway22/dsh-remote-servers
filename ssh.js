/**
 * SSH transport for the remote server manager.
 *
 * This module owns the protocol work only: it opens one SSH connection with
 * password or private-key authentication, verifies the host key (trust on first
 * use, then pin), and runs non-interactive commands with a time and size bound.
 * The Host plugin owns the saved servers, credentials, and connection reuse.
 *
 * The `ssh2` dependency is loaded lazily so a profile that cannot install it
 * still reports a useful "SSH runtime unavailable" state instead of failing to
 * load the whole plugin.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Milliseconds a TCP + SSH handshake may take. */
export const DEFAULT_READY_TIMEOUT_MS = 15000

/** Milliseconds a single command may run before it is interrupted. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30000

/** Largest number of bytes kept per output stream. */
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

/** Lazily resolved `ssh2` module (a CommonJS package). */
let ssh2Module

/**
 * Read a human-readable message from any thrown value.
 * @param error - rejected or thrown value.
 * @returns the message text.
 */
export function messageOf(error) {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

/**
 * Load the ssh2 module once.
 * @returns the module namespace with its client and utility exports.
 * @throws when the dependency is not installed.
 */
export async function loadSsh2() {
  if (ssh2Module === undefined) {
    const loaded = await import('ssh2')
    const namespace = loaded.Client === undefined ? (loaded.default ?? loaded) : loaded
    if (namespace.Client === undefined) throw new Error('the ssh2 package has no Client export')
    ssh2Module = namespace
  }
  return ssh2Module
}

/**
 * Probe whether the SSH runtime can be loaded.
 * @returns availability and, when unavailable, the reason.
 */
export async function sshAvailability() {
  try {
    await loadSsh2()
    return { available: true }
  } catch (error) {
    return { available: false, error: messageOf(error) }
  }
}

/**
 * Pin-style fingerprint of one raw host key.
 * @param key - raw host key bytes announced by the server.
 * @returns the `SHA256:…` fingerprint without padding.
 */
export function fingerprintOfHostKey(key) {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')
  return `SHA256:${digest}`
}

/** Raised when a pinned host key no longer matches the server. */
export class HostKeyMismatchError extends Error {
  /**
   * @param expected - the pinned fingerprint.
   * @param actual - the fingerprint the server announced.
   */
  constructor(expected, actual) {
    super(
      `the server host key does not match the pinned fingerprint (pinned ${expected}, received ${actual}); remove and re-add the server only if this change is expected`,
    )
    this.name = 'HostKeyMismatchError'
    this.code = 'HOST_KEY_MISMATCH'
    this.expected = expected
    this.actual = actual
  }
}

/**
 * Resolve a configured key path into a filesystem path.
 * @param keyPath - absolute path or a path starting with `~`.
 * @returns the absolute path.
 */
export function expandKeyPath(keyPath) {
  if (keyPath === '~') return homedir()
  if (keyPath.startsWith('~/') || keyPath.startsWith('~\\')) {
    return path.join(homedir(), keyPath.slice(2))
  }
  return path.resolve(keyPath)
}

/**
 * Read the private key material for one server.
 * @param server - saved server record.
 * @param secrets - resolved secret payload for that server.
 * @returns the private key text.
 */
async function privateKeyOf(server, secrets) {
  if (typeof secrets.privateKey === 'string' && secrets.privateKey.trim() !== '') {
    return secrets.privateKey
  }
  if (typeof server.keyPath !== 'string' || server.keyPath.trim() === '') {
    throw new Error('no private key is configured for this server')
  }
  try {
    return await readFile(expandKeyPath(server.keyPath), 'utf8')
  } catch (error) {
    throw new Error(`cannot read the private key at ${server.keyPath}: ${messageOf(error)}`)
  }
}

/**
 * Build the ssh2 connect options for one server.
 * @param server - saved server record.
 * @param secrets - resolved secret payload for that server.
 * @param options - ready timeout and host-key capture callback.
 * @returns connect options.
 */
async function connectOptionsOf(server, secrets, options) {
  const config = {
    host: server.host,
    port: server.port,
    username: server.username,
    readyTimeout: options.readyTimeout ?? DEFAULT_READY_TIMEOUT_MS,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
  }
  if (server.auth === 'key') {
    config.privateKey = await privateKeyOf(server, secrets)
    if (typeof secrets.passphrase === 'string' && secrets.passphrase !== '') {
      config.passphrase = secrets.passphrase
    }
  } else {
    if (typeof secrets.password !== 'string' || secrets.password === '') {
      throw new Error('no password is stored for this server')
    }
    config.password = secrets.password
    // Some servers only offer keyboard-interactive password prompts.
    config.tryKeyboard = true
  }
  config.hostVerifier = (key) => {
    const fingerprint = fingerprintOfHostKey(key)
    options.onHostKey?.(fingerprint)
    if (typeof server.hostKey === 'string' && server.hostKey !== '') {
      return server.hostKey === fingerprint
    }
    return true
  }
  return config
}

/**
 * Open one SSH connection and wait until it is authenticated.
 * @param server - saved server record.
 * @param secrets - resolved secret payload for that server.
 * @param options - ready timeout, abort signal, host-key capture callback.
 * @returns the connected client and the announced host-key fingerprint.
 */
export async function connectServer(server, secrets, options = {}) {
  const { Client } = await loadSsh2()
  const client = new Client()
  let announcedHostKey
  let mismatch
  const config = await connectOptionsOf(server, secrets, {
    readyTimeout: options.readyTimeout,
    onHostKey: (fingerprint) => {
      announcedHostKey = fingerprint
      if (typeof server.hostKey === 'string' && server.hostKey !== '' && server.hostKey !== fingerprint) {
        mismatch = new HostKeyMismatchError(server.hostKey, fingerprint)
      }
    },
  })
  if (server.auth !== 'key') {
    const password = config.password
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      finish(prompts.map(() => password))
    })
  }
  // Always keep an error listener: a dropped pooled connection must never throw
  // as an unhandled event after the connect promise settles.
  client.on('error', () => {})

  await new Promise((resolve, reject) => {
    let settled = false
    const settle = (operation) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort)
      operation()
    }
    const onAbort = () => settle(() => {
      client.end()
      reject(new Error('the SSH connection was cancelled'))
    })
    const timer = setTimeout(() => {
      settle(() => {
        client.end()
        reject(new Error(`the SSH connection timed out after ${String(options.readyTimeout ?? DEFAULT_READY_TIMEOUT_MS)} ms`))
      })
    }, (options.readyTimeout ?? DEFAULT_READY_TIMEOUT_MS) + 1000)
    client.once('ready', () => settle(resolve))
    client.once('error', (error) => settle(() => reject(mismatch ?? new Error(messageOf(error)))))
    client.once('close', () =>
      settle(() => reject(mismatch ?? new Error('the SSH connection closed before authentication finished'))),
    )
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        settle(() => reject(new Error('the SSH connection was cancelled')))
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
    client.connect(config)
  })

  if (mismatch !== undefined) {
    client.end()
    throw mismatch
  }
  return { client, hostKey: announcedHostKey }
}

/**
 * Collect one stream into memory with a byte cap.
 * @param stream - readable SSH channel stream.
 * @param maxBytes - most bytes to keep.
 * @param onTruncated - called once when the cap is reached.
 * @returns the collector and its current state.
 */
function collector(maxBytes, onTruncated) {
  const chunks = []
  let kept = 0
  let received = 0
  let truncated = false
  return {
    push(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      received += buffer.length
      if (truncated) return
      const room = maxBytes - kept
      if (buffer.length > room) {
        if (room > 0) {
          chunks.push(buffer.subarray(0, room))
          kept += room
        }
        truncated = true
        onTruncated()
        return
      }
      chunks.push(buffer)
      kept += buffer.length
    },
    get truncated() {
      return truncated
    },
    get received() {
      return received
    },
    text() {
      return Buffer.concat(chunks).toString('utf8')
    },
  }
}

/**
 * Run one non-interactive command on an authenticated connection.
 * @param client - connected ssh2 client.
 * @param command - shell command line.
 * @param options - timeout, output cap, abort signal, pseudo-terminal flag.
 * @returns exit status, captured output, truncation and timing.
 */
export function execOnClient(client, command, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const stdout = collector(maxBytes, () => {})
    const stderr = collector(maxBytes, () => {})
    let settled = false
    let exitCode = null
    let exitSignal = null
    let timer = null
    let abortHandler = null

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      if (abortHandler !== null && options.signal !== undefined) {
        options.signal.removeEventListener('abort', abortHandler)
      }
    }
    const finish = (timedOut) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode,
        signal: exitSignal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        receivedBytes: stdout.received + stderr.received,
        timedOut,
        durationMs: Date.now() - startedAt,
      })
    }
    const interrupt = () => {
      if (settled) return
      try {
        stream.signal('TERM')
      } catch {
        /* the server may not support signals */
      }
      try {
        stream.close()
      } catch {
        /* the channel may already be gone */
      }
      finish(true)
    }

    let stream
    const execOptions = options.pty === true ? { pty: { cols: 120, rows: 40 } } : undefined
    const onExec = (error, channel) => {
      if (error) {
        cleanup()
        if (!settled) {
          settled = true
          reject(new Error(messageOf(error)))
        }
        return
      }
      stream = channel
      channel.on('data', (chunk) => stdout.push(chunk))
      channel.stderr.on('data', (chunk) => stderr.push(chunk))
      channel.once('exit', (code, signal) => {
        exitCode = typeof code === 'number' ? code : null
        exitSignal = typeof signal === 'string' ? signal : null
      })
      channel.once('close', (code, signal) => {
        if (typeof code === 'number') exitCode = code
        if (typeof signal === 'string') exitSignal = signal
        finish(false)
      })
      channel.once('error', (failure) => {
        cleanup()
        if (!settled) {
          settled = true
          reject(new Error(messageOf(failure)))
        }
      })
      timer = setTimeout(interrupt, Math.max(1, timeoutMs))
      if (options.signal !== undefined) {
        abortHandler = interrupt
        if (options.signal.aborted) interrupt()
        else options.signal.addEventListener('abort', abortHandler, { once: true })
      }
    }
    if (execOptions === undefined) client.exec(command, onExec)
    else client.exec(command, execOptions, onExec)
  })
}

/**
 * Connect and run one command, closing the connection afterwards.
 * @param server - saved server record.
 * @param secrets - resolved secret payload for that server.
 * @param command - shell command line.
 * @param options - connect and exec options.
 * @returns the exec result.
 */
export async function runCommand(server, secrets, command, options = {}) {
  const { client } = await connectServer(server, secrets, options)
  try {
    return await execOnClient(client, command, options)
  } finally {
    client.end()
  }
}

/**
 * Connect and collect a short identity summary of the server.
 * @param server - saved server record.
 * @param secrets - resolved secret payload for that server.
 * @param options - connect and exec options.
 * @returns the fingerprint that was announced and the probe result.
 */
export async function probeServer(server, secrets, options = {}) {
  const { client, hostKey } = await connectServer(server, secrets, options)
  try {
    const result = await execOnClient(client, 'whoami && hostname', {
      timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    })
    return { hostKey, ...result }
  } finally {
    client.end()
  }
}
