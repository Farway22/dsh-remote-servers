/**
 * Browser half of the remote servers bundle: an Xterminal-style workbench with
 * a server rail, a session tab strip, a real interactive SSH terminal backed by
 * a streamed PTY, and a docked SFTP file manager.
 *
 * Every remote operation goes through the authenticated same-origin route
 * registered by this package's Host half. The browser never opens an SSH
 * connection and never stores credentials.
 */
window.__ModuleLoader__.load({
  id: 'dsh-remote-servers',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'remoteServers'
    const PANEL_ID = 'remote-servers'
    const ROUTE_PATH = '/remote-servers-api'
    const SELECTED_KEY = 'dsh.remote-servers.selected.v1'
    const TABS_KEY = 'dsh.remote-servers.tabs.v1'
    // Reserved by the UI contract; the interactive terminal relies on the
    // remote shell's own history instead of a local command list.
    const HISTORY_KEY = 'dsh.remote-servers.history.v1'

    const MAX_BUFFER_LINES = 2000
    const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
    const CELL_WIDTH = 7.2
    const CELL_HEIGHT = 17
    const TERMINAL_PAD_X = 24
    const TERMINAL_PAD_Y = 20
    const MIN_COLS = 40
    const MAX_COLS = 300
    const MIN_ROWS = 8
    const MAX_ROWS = 100

    const SHELL_KEYS = {
      ArrowUp: '\x1b[A',
      ArrowDown: '\x1b[B',
      ArrowRight: '\x1b[C',
      ArrowLeft: '\x1b[D',
      Home: '\x1b[H',
      End: '\x1b[F',
      Delete: '\x1b[3~',
      PageUp: '\x1b[5~',
      PageDown: '\x1b[6~',
      Insert: '\x1b[2~',
      F1: '\x1bOP',
      F2: '\x1bOQ',
      F3: '\x1bOR',
      F4: '\x1bOS',
      F5: '\x1b[15~',
      F6: '\x1b[17~',
      F7: '\x1b[18~',
      F8: '\x1b[19~',
      F9: '\x1b[20~',
      F10: '\x1b[21~',
      F11: '\x1b[23~',
      F12: '\x1b[24~',
    }

    const PROMPT_PATTERN =
      /^(?:\[[^\]]{1,80}\][#$>]\s?|[\w.-]+@[\w.-]+(?::[^\s#$>]*)?\s?[$#>]\s?|[\w.-]+[$#>]\s)/u
    const DIAGNOSTIC_ERROR =
      /\b(error|errors|failed|failure|fatal|denied|refused|not found|no such file|cannot|unable|permission denied)\b|错误|失败|无法|找不到|拒绝/u
    const DIAGNOSTIC_WARN = /\b(warn|warning|warnings|deprecated|caution)\b|警告|注意/u

    /**
     * Read a stored JSON list from localStorage.
     * @param key - storage key.
     * @returns the stored array, or an empty array.
     */
    function readStoredList(key) {
      try {
        const raw = window.localStorage.getItem(key)
        if (raw === null || raw === '') return []
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    }

    /**
     * Persist a JSON list in localStorage.
     * @param key - storage key.
     * @param value - list to store.
     */
    function writeStoredList(key, value) {
      try {
        window.localStorage.setItem(key, JSON.stringify(value))
      } catch {
        /* storage may be unavailable */
      }
    }

    /**
     * Read one string from localStorage.
     * @param key - storage key.
     * @returns the stored string, or null.
     */
    function readStoredString(key) {
      try {
        const raw = window.localStorage.getItem(key)
        return raw === null || raw === '' ? null : raw
      } catch {
        return null
      }
    }

    /**
     * Persist one string in localStorage; null removes the key.
     * @param key - storage key.
     * @param value - string to store, or null to clear.
     */
    function writeStoredString(key, value) {
      try {
        if (value === null) window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, value)
      } catch {
        /* storage may be unavailable */
      }
    }

    /**
     * Turn any thrown value into display text.
     * @param failure - caught value.
     * @returns readable message text.
     */
    function messageOf(failure) {
      if (failure instanceof Error && failure.message !== '') return failure.message
      return String(failure)
    }

    /**
     * Render an optional value as plain text.
     * @param value - value from the Host.
     * @returns the text, or an empty string.
     */
    function outputText(value) {
      if (typeof value === 'string') return value
      if (value === null || value === undefined) return ''
      return String(value)
    }

    /**
     * Format a host target as user@host:port.
     * @param server - ServerSummary.
     * @returns the display target.
     */
    function targetOf(server) {
      const username = typeof server.username === 'string' ? server.username : ''
      const host = typeof server.host === 'string' ? server.host : ''
      const port = server.port === null || server.port === undefined ? '' : String(server.port)
      return `${username}@${host}${port === '' ? '' : `:${port}`}`
    }

    /**
     * Pick the display label for a server, falling back to its target.
     * @param server - ServerSummary.
     * @returns the label or target.
     */
    function labelOf(server) {
      if (typeof server.label === 'string' && server.label !== '') return server.label
      return targetOf(server)
    }

    /**
     * Shorten a pinned host-key fingerprint for the status bar.
     * @param value - full "SHA256:…" fingerprint.
     * @returns the shortened fingerprint.
     */
    function shortFingerprint(value) {
      if (typeof value !== 'string' || value === '') return ''
      return value.length <= 16 ? value : `${value.slice(0, 12)}…`
    }

    /**
     * Format an ISO timestamp for the current browser locale.
     * @param value - ISO timestamp.
     * @returns the formatted time, or an empty string.
     */
    function formatTimestamp(value) {
      if (typeof value !== 'string' || value === '') return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      try {
        return new Intl.DateTimeFormat(undefined, {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }

    /**
     * Format a byte count for file rows.
     * @param value - byte count or null.
     * @returns the formatted size, or an em dash for unknown values.
     */
    function formatBytes(value) {
      if (typeof value !== 'number' || Number.isFinite(value) === false || value < 0) return '—'
      if (value < 1024) return `${String(value)} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let size = value / 1024
      let index = 0
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      return `${size >= 10 ? String(Math.round(size)) : size.toFixed(1)} ${units[index]}`
    }

    /**
     * Join a remote directory and one child name.
     * @param directory - absolute remote directory.
     * @param name - child name.
     * @returns the absolute child path.
     */
    function joinRemotePath(directory, name) {
      if (typeof directory !== 'string' || directory === '' || directory === '/') return `/${name}`
      return `${directory.replace(/\/+$/u, '')}/${name}`
    }

    /**
     * Decode base64 text into bytes for a Blob download.
     * @param base64 - base64 payload.
     * @returns the decoded bytes.
     */
    function base64ToBytes(base64) {
      const binary = window.atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      return bytes
    }

    /**
     * Read a File as base64 through FileReader, reporting read progress.
     * @param file - chosen file.
     * @param onProgress - percent callback.
     * @returns a promise for the base64 payload.
     */
    function readFileAsBase64(file, onProgress) {
      return new Promise((resolve, reject) => {
        const reader = new window.FileReader()
        reader.onprogress = (event) => {
          if (event.lengthComputable && event.total > 0) {
            onProgress(Math.round((event.loaded / event.total) * 100))
          }
        }
        reader.onerror = () => {
          reject(reader.error === null ? new Error('FileReader failed') : reader.error)
        }
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : ''
          const comma = result.indexOf(',')
          resolve(comma < 0 ? '' : result.slice(comma + 1))
        }
        reader.readAsDataURL(file)
      })
    }

    /**
     * Strip ANSI CSI/OSC and other terminal control sequences from output.
     * @param text - raw PTY text.
     * @returns printable text.
     */
    function cleanTerminalText(text) {
      return String(text)
        .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '')
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
        .replace(/\u001b[()][0-9A-Za-z]/gu, '')
        .replace(/\u001b[78]/gu, '')
        .replace(/\u001b[@-_]/gu, '')
        .replace(/[\u0000-\u0007\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    }

    /**
     * Apply one chunk of printable PTY text to a terminal buffer.
     * @param terminal - mutable terminal state with `lines` and `cursor`.
     * @param rawText - raw PTY text (escape sequences are stripped here).
     */
    function applyPlainTerminalText(terminal, rawText) {
      const text = cleanTerminalText(rawText)
      if (text === '') return
      const lines = terminal.lines
      for (const character of text) {
        if (character === '\r') {
          terminal.cursor = 0
          continue
        }
        if (character === '\n') {
          lines.push([])
          terminal.cursor = 0
          continue
        }
        const line = lines[lines.length - 1]
        if (character === '\b') {
          if (terminal.cursor > 0) {
            line.splice(terminal.cursor - 1, 1)
            terminal.cursor -= 1
          }
          continue
        }
        if (character === '\t') {
          const pad = 8 - (terminal.cursor % 8)
          for (let index = 0; index < pad; index += 1) {
            if (terminal.cursor < line.length) line[terminal.cursor] = ' '
            else line.push(' ')
            terminal.cursor += 1
          }
          continue
        }
        if (terminal.cursor < line.length) line[terminal.cursor] = character
        else line.push(character)
        terminal.cursor += 1
      }
      if (lines.length > MAX_BUFFER_LINES) lines.splice(0, lines.length - MAX_BUFFER_LINES)
    }

    /**
     * Apply one PTY chunk to a line-buffer terminal state.
     *
     * The buffer is an array of lines, and every line is an array of code
     * points so cursor insertions and the remote echo stay consistent. `\r`
     * rewinds to the line start, `\n` opens a new line, `\b` deletes the
     * previous character, and tabs expand to the next eight-column stop.
     * Erase-screen sequences clear the local buffer at the exact point where
     * they appear in the chunk.
     * @param terminal - mutable terminal state with `lines` and `cursor`.
     * @param raw - raw PTY text.
     */
    function applyTerminalChunk(terminal, raw) {
      const rawText = String(raw)
      const clearPattern = /\u001b\[[23]J|\u001bc/u
      if (clearPattern.test(rawText) === false) {
        applyPlainTerminalText(terminal, rawText)
        return
      }
      const segments = rawText.split(clearPattern)
      for (let index = 0; index < segments.length; index += 1) {
        if (index > 0) {
          terminal.lines = [[]]
          terminal.cursor = 0
        }
        applyPlainTerminalText(terminal, segments[index])
      }
    }

    /**
     * Read the active locale id from the Harness locale service.
     * @param ctx - plugin context.
     * @param t - bound translator.
     * @returns the localized locale label.
     */
    function localeLabelOf(ctx, t) {
      try {
        if (ctx !== null && ctx.locale !== undefined && typeof ctx.locale.getLocale === 'function') {
          const snapshot = ctx.locale.getLocale()
          const active =
            snapshot !== null && typeof snapshot === 'object' && typeof snapshot.active === 'string'
              ? snapshot.active
              : ''
          if (active === 'zh') return t('language.zh')
          if (active === 'en') return t('language.en')
          if (active !== '') return active.toUpperCase()
        }
      } catch {
        /* older clients may not expose getLocale */
      }
      return '—'
    }

    /**
     * The blank add-server draft.
     * @returns a fresh draft.
     */
    function emptyDraft() {
      return {
        label: '',
        host: '',
        port: '22',
        username: '',
        auth: 'password',
        password: '',
        keyPath: '',
        privateKey: '',
        passphrase: '',
      }
    }

    /**
     * Validate the add-server dialog client-side.
     * @param t - bound translator.
     * @param draft - current draft.
     * @returns field name to message map; empty when valid.
     */
    function draftErrors(t, draft) {
      const errors = {}
      if (draft.host.trim() === '') errors.host = t('servers.errorHost')
      if (draft.username.trim() === '') errors.username = t('servers.errorUsername')
      const portText = draft.port.trim()
      if (portText !== '') {
        const port = Number(portText)
        if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = t('servers.errorPort')
      }
      if (draft.auth === 'password') {
        if (draft.password === '') errors.password = t('servers.errorPassword')
      } else if (draft.keyPath.trim() === '' && draft.privateKey.trim() === '') {
        errors.key = t('servers.errorKey')
      }
      return errors
    }

    const zh = {
      'panel.title': '远程服务器',
      'panel.backToChat': '返回对话',
      loading: '加载中…',
      dismiss: '关闭',
      cancel: '取消',
      confirm: '确定',
      'servers.title': '服务器',
      'servers.add': '添加服务器',
      'servers.searchPlaceholder': '搜索服务器',
      'servers.empty': '还没有服务器。',
      'servers.emptyHint': '点「+ 添加服务器」创建第一个连接。',
      'servers.noMatch': '没有匹配的服务器。',
      'picker.title': '服务器',
      'picker.hint': '智能体的服务器工具会默认使用这台服务器。',
      'picker.select': '选择服务器',
      'picker.none': '服务器',
      'picker.empty': '还没有服务器，先在远程服务器面板里添加。',
      'picker.clear': '清除选择',
      'picker.cancel': '取消',
      'picker.apply': '应用',
      'picker.current': '已选',
      'picker.noCurrent': '未选择',
      'servers.remove': '删除服务器',
      'servers.confirmRemove': '确认删除?',
      'servers.connected': '已连接',
      'servers.offline': '未连接',
      'servers.label': '名称（可选）',
      'servers.labelPlaceholder': '例如 生产服务器',
      'servers.host': '主机',
      'servers.hostPlaceholder': '例如 192.168.1.10',
      'servers.port': '端口',
      'servers.portPlaceholder': '22',
      'servers.username': '用户名',
      'servers.usernamePlaceholder': '例如 root',
      'servers.auth': '认证方式',
      'servers.authPassword': '密码',
      'servers.authKey': '私钥',
      'servers.password': '密码',
      'servers.passwordPlaceholder': 'SSH 登录密码',
      'servers.keyPath': '私钥文件路径',
      'servers.keyPathPlaceholder': '例如 C:\\Users\\me\\.ssh\\id_ed25519',
      'servers.keyHint': '本机 OpenSSH 私钥的绝对路径',
      'servers.privateKey': '或粘贴私钥',
      'servers.privateKeyPlaceholder': '-----BEGIN OPENSSH PRIVATE KEY-----',
      'servers.passphrase': '私钥口令（可选）',
      'servers.passphrasePlaceholder': '私钥有口令时填写',
      'servers.errorHost': '请填写主机',
      'servers.errorUsername': '请填写用户名',
      'servers.errorPort': '端口需为 1–65535',
      'servers.errorPassword': '请填写密码',
      'servers.errorKey': '请填写私钥路径或粘贴私钥',
      'add.title': '添加服务器',
      'add.submit': '添加',
      'add.adding': '添加中…',
      'tabs.new': '新建',
      'tabs.close': '关闭会话',
      'tabs.allOpen': '所有服务器都已打开',
      'tabs.noServers': '还没有可打开的服务器',
      'terminal.noSession': '未打开会话',
      'terminal.noSessionHint': '从左侧选择一个服务器，或点「+ 新建」打开会话。',
      'terminal.connecting': '正在连接…',
      'terminal.disconnected': '连接已断开。',
      'terminal.exited': '会话已结束。',
      'terminal.exitCode': '退出码 {code}',
      'terminal.signal': '信号 {signal}',
      'terminal.failed': '会话出错：{message}',
      'terminal.reconnect': '重新连接',
      'terminal.test': '测试连接',
      'terminal.testing': '测试中…',
      'terminal.disconnect': '断开',
      'terminal.disconnecting': '断开中…',
      'terminal.clear': '清屏',
      'terminal.files': '文件目录',
      'terminal.filesShow': '显示文件目录',
      'terminal.filesHide': '隐藏文件目录',
      'terminal.inputLabel': '终端输入',
      'terminal.backToBottom': '回到底部',
      'terminal.statusConnected': '已连接',
      'terminal.statusConnecting': '连接中',
      'terminal.statusDisconnected': '已断开',
      'terminal.statusError': '出错',
      'terminal.statusExited': '已结束',
      'files.title': '文件目录',
      'files.empty': '目录为空。',
      'files.error': '无法读取目录：{message}',
      'files.retry': '重试',
      'files.home': '主目录',
      'files.refresh': '刷新',
      'files.parent': '上级目录',
      'files.mkdir': '新建目录',
      'files.upload': '上传',
      'files.download': '下载',
      'files.rename': '重命名',
      'files.delete': '删除',
      'files.name': '名称',
      'files.size': '大小',
      'files.modified': '修改时间',
      'files.typeDir': '目录',
      'files.typeFile': '文件',
      'files.typeLink': '链接',
      'files.typeOther': '其他',
      'files.mkdirPrompt': '新目录名称',
      'files.renamePrompt': '新名称',
      'files.deletePrompt': '确定删除「{name}」？',
      'files.uploading': '正在上传 {name}（{percent}%）',
      'files.downloading': '正在下载 {name}…',
      'files.uploadTooLarge': '文件超过 8 MiB，无法上传。',
      'files.nameRequired': '请输入名称。',
      'files.nameInvalid': '名称不能包含「/」或为「.」「..」。',
      'files.fileOnly': '只能下载文件',
      'status.sshAvailable': 'SSH 可用',
      'status.sshUnavailable': 'SSH 不可用',
      'status.noSession': '未连接',
      'status.target': '目标',
      'status.fingerprint': '指纹',
      'status.noFingerprint': '未固定',
      'status.latency': '延迟 {ms} ms',
      'status.locale': '语言',
      'status.encoding': 'UTF-8',
      'language.zh': '中文',
      'language.en': '英语',
      'ssh.unavailable': 'SSH 运行环境不可用',
      'error.unreachable': '无法连接服务器管理服务：{message}',
      'error.badResponse': '服务器管理服务返回 HTTP {status}',
      'error.streamClosed': '终端流意外关闭。',
      'error.shellStart': '服务器没有返回终端会话。',
    }

    const en = {
      'panel.title': 'Remote servers',
      'panel.backToChat': 'Back to chat',
      loading: 'Loading…',
      dismiss: 'Dismiss',
      cancel: 'Cancel',
      confirm: 'Confirm',
      'servers.title': 'Servers',
      'servers.add': 'Add server',
      'servers.searchPlaceholder': 'Search servers',
      'servers.empty': 'No servers yet.',
      'servers.emptyHint': 'Click “+ Add server” to create your first connection.',
      'servers.noMatch': 'No matching servers.',
      'picker.title': 'Server',
      'picker.hint': 'Agent server tools default to this server.',
      'picker.select': 'Choose a server',
      'picker.none': 'Server',
      'picker.empty': 'No servers yet; add one in the Remote servers panel first.',
      'picker.clear': 'Clear selection',
      'picker.cancel': 'Cancel',
      'picker.apply': 'Apply',
      'picker.current': 'Selected',
      'picker.noCurrent': 'None',
      'servers.remove': 'Remove server',
      'servers.confirmRemove': 'Sure?',
      'servers.connected': 'Connected',
      'servers.offline': 'Offline',
      'servers.label': 'Label (optional)',
      'servers.labelPlaceholder': 'e.g. Production box',
      'servers.host': 'Host',
      'servers.hostPlaceholder': 'e.g. 192.168.1.10',
      'servers.port': 'Port',
      'servers.portPlaceholder': '22',
      'servers.username': 'Username',
      'servers.usernamePlaceholder': 'e.g. root',
      'servers.auth': 'Authentication',
      'servers.authPassword': 'Password',
      'servers.authKey': 'Private key',
      'servers.password': 'Password',
      'servers.passwordPlaceholder': 'SSH login password',
      'servers.keyPath': 'Private key path',
      'servers.keyPathPlaceholder': 'e.g. C:\\Users\\me\\.ssh\\id_ed25519',
      'servers.keyHint': 'Absolute path to an OpenSSH private key on this machine',
      'servers.privateKey': 'Or paste a private key',
      'servers.privateKeyPlaceholder': '-----BEGIN OPENSSH PRIVATE KEY-----',
      'servers.passphrase': 'Key passphrase (optional)',
      'servers.passphrasePlaceholder': 'Only if the key is encrypted',
      'servers.errorHost': 'Host is required',
      'servers.errorUsername': 'Username is required',
      'servers.errorPort': 'Port must be 1–65535',
      'servers.errorPassword': 'Password is required',
      'servers.errorKey': 'Provide a key path or paste a private key',
      'add.title': 'Add server',
      'add.submit': 'Add',
      'add.adding': 'Adding…',
      'tabs.new': 'New',
      'tabs.close': 'Close session',
      'tabs.allOpen': 'All servers are already open',
      'tabs.noServers': 'No servers to open yet',
      'terminal.noSession': 'No session open',
      'terminal.noSessionHint': 'Pick a server on the left, or click “+ New” to open one.',
      'terminal.connecting': 'Connecting…',
      'terminal.disconnected': 'Disconnected.',
      'terminal.exited': 'Session ended.',
      'terminal.exitCode': 'Exit code {code}',
      'terminal.signal': 'Signal {signal}',
      'terminal.failed': 'Session error: {message}',
      'terminal.reconnect': 'Reconnect',
      'terminal.test': 'Test connection',
      'terminal.testing': 'Testing…',
      'terminal.disconnect': 'Disconnect',
      'terminal.disconnecting': 'Disconnecting…',
      'terminal.clear': 'Clear',
      'terminal.files': 'Files',
      'terminal.filesShow': 'Show file panel',
      'terminal.filesHide': 'Hide file panel',
      'terminal.inputLabel': 'Terminal input',
      'terminal.backToBottom': 'Jump to bottom',
      'terminal.statusConnected': 'Connected',
      'terminal.statusConnecting': 'Connecting',
      'terminal.statusDisconnected': 'Disconnected',
      'terminal.statusError': 'Error',
      'terminal.statusExited': 'Ended',
      'files.title': 'Files',
      'files.empty': 'This directory is empty.',
      'files.error': 'Cannot read directory: {message}',
      'files.retry': 'Retry',
      'files.home': 'Home',
      'files.refresh': 'Refresh',
      'files.parent': 'Parent folder',
      'files.mkdir': 'New folder',
      'files.upload': 'Upload',
      'files.download': 'Download',
      'files.rename': 'Rename',
      'files.delete': 'Delete',
      'files.name': 'Name',
      'files.size': 'Size',
      'files.modified': 'Modified',
      'files.typeDir': 'Folder',
      'files.typeFile': 'File',
      'files.typeLink': 'Link',
      'files.typeOther': 'Other',
      'files.mkdirPrompt': 'New folder name',
      'files.renamePrompt': 'New name',
      'files.deletePrompt': 'Delete “{name}”?',
      'files.uploading': 'Uploading {name} ({percent}%)',
      'files.downloading': 'Downloading {name}…',
      'files.uploadTooLarge': 'This file is larger than 8 MiB and cannot be uploaded.',
      'files.nameRequired': 'Enter a name.',
      'files.nameInvalid': 'The name cannot contain “/” or be “.” or “..”.',
      'files.fileOnly': 'Only files can be downloaded',
      'status.sshAvailable': 'SSH available',
      'status.sshUnavailable': 'SSH unavailable',
      'status.noSession': 'No session',
      'status.target': 'Target',
      'status.fingerprint': 'Fingerprint',
      'status.noFingerprint': 'Not pinned',
      'status.latency': 'Latency {ms} ms',
      'status.locale': 'Language',
      'status.encoding': 'UTF-8',
      'language.zh': 'Chinese',
      'language.en': 'English',
      'ssh.unavailable': 'The SSH runtime is unavailable',
      'error.unreachable': 'Cannot reach the server manager: {message}',
      'error.badResponse': 'The server manager returned HTTP {status}',
      'error.streamClosed': 'The terminal stream closed unexpectedly.',
      'error.shellStart': 'The server did not return a terminal session.',
    }

    const CSS = `
.rs-page{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45}
.rs-tabsBar{display:flex;flex:none;align-items:stretch;gap:0;height:34px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.rs-brand{display:flex;flex:none;align-items:center;gap:6px;padding:0 12px;border-right:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;white-space:nowrap}
.rs-brandText{max-width:130px;overflow:hidden;text-overflow:ellipsis}
.rs-tabsScroll{display:flex;flex:1;align-items:end;gap:0;min-width:0;overflow-x:auto;overflow-y:hidden}
.rs-tab{display:flex;flex:none;align-items:center;max-width:220px;height:30px;border-top:2px solid var(--dsw-alias-bg-layer-1);border-right:1px solid var(--dsw-alias-border-l1);background:0 0;color:var(--dsw-alias-label-tertiary);transition:background-color 140ms ease,color 140ms ease,border-color 140ms ease}
.rs-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.rs-tabActive,.rs-tabActive:hover{background:var(--dsw-alias-bg-base);border-top-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.rs-tabMain{display:flex;flex:none;align-items:center;max-width:180px;height:100%;padding:0 8px;border:0;background:0 0;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.rs-tabLabel{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-tabClose{flex:none;display:flex;align-items:center;justify-content:center;width:18px;height:18px;margin-right:4px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:1;cursor:pointer}
.rs-tabClose:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.rs-tabsActions{display:flex;flex:none;align-items:center;gap:6px;padding:0 10px;position:relative}
.rs-menuWrap{position:relative}
.rs-menuBackdrop{position:fixed;inset:0;z-index:40;border:0;background:0 0;cursor:default}
.rs-menu{position:absolute;top:calc(100% + 6px);right:0;z-index:41;width:230px;max-height:300px;overflow:auto;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);box-shadow:0 16px 48px var(--dsw-alias-bg-overlay)}
.rs-menuItem{display:flex;flex-direction:column;align-items:flex-start;gap:1px;width:100%;padding:5px 8px;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.rs-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-menuLabel{max-width:100%;overflow:hidden;font-size:12px;text-overflow:ellipsis;white-space:nowrap}
.rs-menuAddress{max-width:100%;overflow:hidden;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.rs-menuEmpty{padding:8px;color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}
.rs-btn{display:inline-flex;flex:none;align-items:center;justify-content:center;gap:6px;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
.rs-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.rs-btn:disabled{opacity:.5;cursor:not-allowed}
.rs-btnPrimary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);font-weight:600}
.rs-btnPrimary:hover:not(:disabled){filter:brightness(1.06)}
.rs-btnSmall{height:24px;padding:0 8px;font-size:11px}
.rs-btnDanger{color:var(--dsw-alias-state-error-primary)}
.rs-iconBtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:inherit;font:inherit;font-size:12px;line-height:1;cursor:pointer}
.rs-iconBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.rs-iconBtn:disabled{opacity:.5;cursor:not-allowed}
.rs-banner{display:flex;flex:none;align-items:flex-start;gap:10px;margin:6px 10px 0;padding:7px 10px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-state-error-primary);font-size:12px}
.rs-bannerWarn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.rs-bannerText{flex:1;min-width:0;max-height:76px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.rs-bannerDetail{display:block;margin-top:2px;color:var(--dsw-alias-label-tertiary)}
.rs-content{display:flex;flex:1 1 auto;min-width:0;min-height:0;overflow:hidden}
.rs-rail{display:flex;flex:0 0 230px;flex-direction:column;width:230px;min-width:0;min-height:0;border-right:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.rs-railHead{display:flex;flex:none;align-items:center;justify-content:space-between;padding:8px 10px 6px;color:var(--dsw-alias-label-tertiary);font-size:11px}
.rs-railTitle{font-weight:600}
.rs-addServer{display:flex;flex:none;align-items:center;justify-content:center;height:28px;margin:0 10px 8px;padding:0 10px;border:1px solid var(--dsw-alias-brand-primary);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
.rs-addServer:hover{filter:brightness(1.06)}
.rs-search{box-sizing:border-box;flex:none;height:26px;margin:0 10px 8px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.rs-search:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color)}
.rs-railList{flex:1 1 auto;min-height:0;padding:2px 6px 10px;overflow:auto}
.rs-railRow{display:flex;align-items:center;gap:2px;min-width:0;border-radius:var(--dsw-radius-sm)}
.rs-railRow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-railRowActive,.rs-railRowActive:hover{background:var(--dsw-alias-interactive-bg-active)}
.rs-railDot{flex:none;width:6px;height:6px;margin:0 5px 0 6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.rs-railDotOn{background:var(--dsw-alias-state-success-primary)}
.rs-railMain{display:flex;flex:1;flex-direction:column;align-items:flex-start;gap:0;min-width:0;padding:5px 4px;border:0;background:0 0;color:inherit;font:inherit;text-align:left;cursor:pointer}
.rs-railLabel{max-width:100%;overflow:hidden;font-size:12px;font-weight:500;text-overflow:ellipsis;white-space:nowrap}
.rs-railAddress{max-width:100%;overflow:hidden;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.rs-railRemove{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:1;cursor:pointer;opacity:0}
.rs-railRow:hover .rs-railRemove,.rs-railRowActive .rs-railRemove,.rs-railRemove:focus-visible{opacity:1}
.rs-railRemove:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.rs-railRemoveArmed{width:auto;padding:0 6px;background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);font-size:10px;opacity:1}
.rs-railEmpty{display:flex;flex-direction:column;gap:6px;padding:14px 8px;color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}
.rs-railEmptyHint{margin:0;line-height:1.6}
.rs-center{display:flex;flex:1;min-width:0;min-height:0;flex-direction:column;padding:8px 10px}
.rs-terminalCard{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.rs-termHead{display:flex;flex:none;align-items:center;gap:8px;height:34px;padding:0 10px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.rs-termHeadMain{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
.rs-termStateDot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.rs-termStateOn{background:var(--dsw-alias-state-success-primary)}
.rs-termStateWarn{background:var(--dsw-alias-state-warn-primary)}
.rs-termStateError{background:var(--dsw-alias-state-error-primary)}
.rs-termTitle{max-width:220px;overflow:hidden;font-size:12px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.rs-termTarget{max-width:260px;overflow:hidden;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;text-overflow:ellipsis;white-space:nowrap}
.rs-termState{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}
.rs-termActions{display:flex;flex:none;align-items:center;gap:4px}
.rs-termNotice{display:flex;flex:none;align-items:center;gap:8px;padding:5px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px}
.rs-termNoticeText{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word}
.rs-termNoticeError{color:var(--dsw-alias-state-error-primary)}
.rs-termNoticeWarn{color:var(--dsw-alias-state-warn-primary)}
.rs-termWrap{position:relative;display:flex;flex:1;min-height:0;flex-direction:column}
.rs-termBody{flex:1;min-height:0;padding:8px 12px 12px;overflow:auto;color:var(--dsw-alias-label-primary);font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:1.55;cursor:text}
.rs-termBody ::selection{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}
.rs-termLine{min-height:1.55em;white-space:pre;word-break:break-all}
.rs-termPrompt{color:var(--dsw-alias-label-tertiary)}
.rs-termPlain{color:var(--dsw-alias-label-primary)}
.rs-termErr{color:var(--dsw-alias-state-error-primary)}
.rs-termWarn{color:var(--dsw-alias-state-warn-primary)}
.rs-termCaret{display:inline-block;width:7px;height:1.1em;vertical-align:-2px;background:var(--dsw-alias-label-primary);animation:rsCaret 1.05s steps(1) infinite}
.rs-termInput{position:absolute;left:0;bottom:0;width:1px;height:1px;padding:0;border:0;opacity:0;resize:none;overflow:hidden}
.rs-jumpChip{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);height:24px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;box-shadow:0 4px 16px var(--dsw-alias-bg-overlay)}
.rs-jumpChip:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-terminalEmpty{display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:24px;color:var(--dsw-alias-label-tertiary);font-size:13px;text-align:center}
.rs-terminalEmptyTitle{margin:0;color:var(--dsw-alias-label-secondary);font-size:14px;font-weight:600}
.rs-terminalEmptyHint{margin:0;max-width:360px;line-height:1.6}
.rs-dock{display:flex;flex:0 0 320px;flex-direction:column;width:320px;min-width:0;min-height:0;border-left:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.rs-dockHead{display:flex;flex:none;align-items:center;justify-content:space-between;gap:8px;height:34px;padding:0 10px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.rs-dockTitle{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600}
.rs-crumbs{display:flex;flex:none;align-items:center;gap:2px;min-height:28px;padding:3px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);overflow-x:auto;font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;white-space:nowrap}
.rs-crumb{padding:1px 3px;border:0;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
.rs-crumb:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rs-crumb:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.rs-crumbSep{padding:0;color:var(--dsw-alias-label-tertiary)}
.rs-fileTools{display:flex;flex:none;flex-wrap:wrap;gap:4px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.rs-fileTool{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
.rs-fileTool:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rs-fileTool:disabled{opacity:.45;cursor:not-allowed}
.rs-fileToolDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary)}
.rs-fileProgress{padding:5px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-fileNotice{display:flex;align-items:flex-start;gap:6px;padding:5px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-state-error-primary);font-size:11px}
.rs-fileNoticeText{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word}
.rs-filePrompt{display:flex;flex:none;flex-direction:column;gap:5px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
.rs-filePromptLabel{color:var(--dsw-alias-label-tertiary);font-size:11px}
.rs-filePromptText{color:var(--dsw-alias-label-primary);font-size:12px;word-break:break-word}
.rs-filePromptInput{box-sizing:border-box;width:100%;height:24px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace)}
.rs-filePromptInput:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color)}
.rs-filePromptActions{display:flex;justify-content:flex-end;gap:5px}
.rs-fileList{flex:1;min-height:0;overflow:auto}
.rs-fileHeadRow,.rs-fileRow{display:grid;grid-template-columns:18px minmax(0,1fr) 62px 90px;align-items:center;gap:6px;width:100%;padding:0 8px}
.rs-fileHeadRow{position:sticky;top:0;z-index:1;height:24px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);font-size:10px;text-align:left}
.rs-fileRow{height:28px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:0 0;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:background-color 120ms ease}
.rs-fileRow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-fileRowSelected,.rs-fileRowSelected:hover{background:var(--dsw-alias-interactive-bg-active)}
.rs-fileGlyph{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}
.rs-fileGlyph-dir{color:var(--dsw-alias-brand-primary)}
.rs-fileGlyph-link{color:var(--dsw-alias-state-warn-primary)}
.rs-fileName{overflow:hidden;font-size:12px;text-overflow:ellipsis;white-space:nowrap}
.rs-fileSize,.rs-fileTime{overflow:hidden;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.rs-fileEmpty{display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:20px 12px;color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}
.rs-fileEmptyActions{display:flex;gap:6px}
.rs-fileEmptyText{margin:0;line-height:1.6;word-break:break-word}
.rs-fileSkeleton{display:flex;flex-direction:column;gap:6px;padding:8px}
.rs-skeletonRow{display:grid;grid-template-columns:18px minmax(0,1fr) 62px 90px;align-items:center;gap:6px;height:28px;padding:0 8px}
.rs-skeletonBar{height:10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);animation:rsPulse 1.2s ease-in-out infinite}
.rs-skeletonBarShort{width:60%}
.rs-statusBar{display:flex;flex:none;align-items:center;gap:12px;height:30px;padding:0 12px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden}
.rs-statusItem{display:inline-flex;align-items:center;gap:5px;min-width:0;white-space:nowrap}
.rs-statusMono{max-width:240px;overflow:hidden;font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);text-overflow:ellipsis}
.rs-statusKey{color:var(--dsw-alias-label-tertiary)}
.rs-statusDot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.rs-statusDotOn{background:var(--dsw-alias-state-success-primary)}
.rs-statusDotError{background:var(--dsw-alias-state-error-primary)}
.rs-statusSpacer{flex:1}
.rs-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-overlay)}
.rs-dialog{display:flex;flex-direction:column;width:min(540px,94vw);max-height:86vh;overflow:hidden;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);box-shadow:0 16px 48px var(--dsw-alias-bg-overlay);animation:rsDialogIn 140ms ease-out}
.rs-dialogHead{display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:13px;font-weight:600}
.rs-dialogBody{display:flex;flex:1;flex-direction:column;min-height:0;padding:12px 14px;overflow:auto}
.rs-form{display:flex;flex-direction:column;gap:9px}
.rs-formRow{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.rs-formGroup{display:flex;flex-direction:column;gap:9px}
.rs-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.rs-fieldLabel{color:var(--dsw-alias-label-tertiary);font-size:11px}
.rs-fieldError{color:var(--dsw-alias-state-error-primary);font-size:11px}
.rs-fieldHint{color:var(--dsw-alias-label-tertiary);font-size:10px}
.rs-input{box-sizing:border-box;width:100%;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.rs-input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color)}
.rs-textarea{height:auto;min-height:64px;padding:6px 8px;resize:vertical;line-height:1.5;font-family:var(--dsh-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px}
.rs-formError{padding:6px 8px;max-height:120px;overflow:auto;border:1px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-state-error-primary);font-size:11px;white-space:pre-wrap;word-break:break-word}
.rs-formActions{display:flex;flex:none;justify-content:flex-end;gap:6px;margin-top:2px}
.rs-hiddenInput{display:none}
.rs-muted{color:var(--dsw-alias-label-tertiary);font-size:11px}
.rs-addServer:focus-visible,.rs-btn:focus-visible,.rs-iconBtn:focus-visible,.rs-tab:focus-visible,.rs-tabClose:focus-visible,.rs-railMain:focus-visible,.rs-railRemove:focus-visible,.rs-crumb:focus-visible,.rs-fileTool:focus-visible,.rs-fileRow:focus-visible,.rs-termBody:focus-visible,.rs-jumpChip:focus-visible,.rs-menuItem:focus-visible,.rs-pickerTrigger:focus-visible,.rs-pickerItem:focus-visible{outline:none;box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color)}
@keyframes rsCaret{0%,49%{opacity:1}50%,100%{opacity:0}}
@keyframes rsPulse{0%,100%{opacity:.35}50%{opacity:.85}}
@keyframes rsDialogIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion: reduce){.rs-termCaret,.rs-skeletonBar,.rs-dialog{animation:none}.rs-btn,.rs-tab,.rs-fileRow{transition:none}}
@media (max-width:1000px){.rs-rail{flex-basis:200px;width:200px}.rs-dock{flex-basis:284px;width:284px}}
.rs-picker{position:relative;display:inline-flex;flex:none;align-items:center}
.rs-picker{position:relative;display:inline-flex;flex:none;align-items:center;min-width:0}
.rs-pickerTrigger{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:220px;height:28px;padding:0 4px 0 8px;border:none;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.rs-pickerTrigger:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-pickerTrigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
.rs-pickerGlyph{flex:none;display:inline-flex}
.rs-pickerGlyph svg{width:14px;height:14px}
.rs-pickerLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-pickerDialog{width:min(420px,92vw);max-height:70vh;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 16px 48px rgba(0,0,0,.3)}
.rs-pickerDialog:not([open]){display:none}
.rs-pickerDialog::backdrop{background:rgba(0,0,0,.35)}
.rs-pickerHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:13px;font-weight:600}
.rs-pickerClose{width:20px;height:20px;border:none;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:14px;cursor:pointer}
.rs-pickerClose:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-pickerBody{display:flex;flex-direction:column;gap:1px;max-height:52vh;padding:8px;overflow:auto}
.rs-pickerEmpty{padding:10px 8px;color:var(--dsw-alias-label-tertiary);font-size:12px}
.rs-pickerItem{display:flex;align-items:center;gap:6px;padding:5px 8px;border:none;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;text-align:left;cursor:pointer}
.rs-pickerItem:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rs-pickerItemOn{color:var(--dsw-alias-label-primary)}
.rs-pickerItemLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-pickerItemAddress{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-pickerItemCheck{flex:none;color:var(--dsw-alias-brand-primary);font-size:12px}
.rs-pickerDot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.rs-pickerDotOn{background:var(--dsw-alias-state-success-primary)}
.rs-pickerFooter{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--dsw-alias-border-l2)}
.rs-pickerNote{color:var(--dsw-alias-label-tertiary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px}
.rs-pickerBtn{height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.rs-pickerBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-pickerBtn:disabled{opacity:.5;cursor:not-allowed}
.rs-pickerBtnPrimary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}
`

    /**
     * Small monochrome server icon used by the sidebar panel entry.
     * @param props - icon props with an optional pixel size.
     * @returns the icon element.
     */
    function PanelIcon({ size }) {
      const edge = typeof size === 'number' ? size : 16
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('rect', { x: 2.2, y: 2.4, width: 11.6, height: 4.6, rx: 1.1, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('rect', { x: 2.2, y: 9, width: 11.6, height: 4.6, rx: 1.1, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 4.4, cy: 4.7, r: 0.75, fill: 'currentColor' }),
        h('circle', { cx: 4.4, cy: 11.3, r: 0.75, fill: 'currentColor' }),
        h('path', { d: 'M7 4.7h4.6M7 11.3h2.8', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        h('path', {
          d: 'M11.1 10.2l1.5 1.2-1.5 1.2',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /**
     * Monochrome SFTP entry glyph.
     * @param props - entry type and optional pixel size.
     * @returns the icon element.
     */
    function FileGlyph({ type, size }) {
      const edge = typeof size === 'number' ? size : 14
      const base = {
        width: edge,
        height: edge,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }
      if (type === 'dir') {
        return h(
          'svg',
          base,
          h('path', {
            d: 'M1.8 4.4c0-.7.6-1.3 1.3-1.3h3l1.2 1.4h5.6c.7 0 1.3.6 1.3 1.3v5.5c0 .7-.6 1.3-1.3 1.3H3.1c-.7 0-1.3-.6-1.3-1.3V4.4z',
            stroke: 'currentColor',
            strokeWidth: 1.1,
            strokeLinejoin: 'round',
          }),
        )
      }
      if (type === 'link') {
        return h(
          'svg',
          base,
          h('path', {
            d: 'M6.4 9.6l3.2-3.2M5.1 10.9H3.6a2.1 2.1 0 010-4.2h2M10.9 5.1h1.5a2.1 2.1 0 010 4.2h-2',
            stroke: 'currentColor',
            strokeWidth: 1.1,
            strokeLinecap: 'round',
          }),
        )
      }
      if (type === 'other') {
        return h('svg', base, h('rect', { x: 3, y: 3, width: 10, height: 10, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.1 }))
      }
      return h(
        'svg',
        base,
        h('path', {
          d: 'M4 1.9h5.2l2.8 2.8v9.4H4V1.9z',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M9.2 1.9v2.8h2.8', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' }),
      )
    }

    /**
     * Composer server picker: pins the server this Session's agent tools default
     * to. Registered in `conversation.input.left`, mirroring the DB Workbench
     * picker: no selection means no default target, so tools must be given one
     * explicitly.
     * @param props - bound translator, Host caller, and the Session id.
     * @returns the trigger button and its dialog.
     */
    function ServerPicker({ t, call, sessionId }) {
      const [servers, setServers] = useState([])
      const [selection, setSelection] = useState(null)
      const [pendingId, setPendingId] = useState('')
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const mounted = useRef(true)
      const dialogRef = useRef(null)

      const refresh = useCallback(async () => {
        try {
          const stateValue = await call('state')
          if (!mounted.current) return
          setServers(Array.isArray(stateValue?.servers) ? stateValue.servers : [])
          if (typeof sessionId !== 'string' || sessionId === '') return
          try {
            const selectedValue = await call('selected', { sessionId })
            if (!mounted.current) return
            const next = selectedValue?.selection ?? null
            setSelection(next)
            setPendingId(next === null ? '' : next.id)
          } catch {
            /* the selection is optional */
          }
        } catch {
          /* the picker stays empty while the plugin backend is unavailable */
        }
      }, [call, sessionId])

      useEffect(() => {
        mounted.current = true
        void refresh()
        return () => {
          mounted.current = false
        }
      }, [refresh])

      useEffect(() => {
        if (open) void refresh()
      }, [open, refresh])

      useEffect(() => {
        const dialog = dialogRef.current
        if (dialog === null) return
        if (open && dialog.open !== true) {
          if (typeof dialog.showModal === 'function') dialog.showModal()
          else dialog.setAttribute('open', '')
        } else if (!open && dialog.open === true) {
          if (typeof dialog.close === 'function') dialog.close()
          else dialog.removeAttribute('open')
        }
      }, [open])

      useEffect(() => {
        if (!open) return
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setOpen(false)
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [open])

      const apply = useCallback(
        async (serverId) => {
          if (busy) return
          if (typeof sessionId !== 'string' || sessionId === '') {
            setError(t('picker.empty'))
            return
          }
          setBusy(true)
          setError(null)
          try {
            const value = await call('select', { sessionId, serverId })
            if (!mounted.current) return
            const next = value?.selection ?? null
            setSelection(next)
            setPendingId(next === null ? '' : next.id)
            setOpen(false)
          } catch (failure) {
            if (mounted.current) setError(messageOf(failure))
          } finally {
            if (mounted.current) setBusy(false)
          }
        },
        [busy, call, sessionId, t],
      )

      const pendingServer =
        pendingId === '' ? null : (servers.find((server) => server.id === pendingId) ?? null)
      const label = selection === null ? t('picker.none') : labelOf(selection)
      const note =
        pendingServer === null ? t('picker.noCurrent') : `${t('picker.current')} ${labelOf(pendingServer)}`
      return h(
        'div',
        { className: 'rs-picker' },
        h(
          'button',
          {
            type: 'button',
            className: 'rs-pickerTrigger',
            title: t('picker.select'),
            'aria-label': t('picker.select'),
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen((current) => !current),
          },
          h('span', { className: 'rs-pickerGlyph' }, h(PanelIcon, { size: 14 })),
          h('span', { className: 'rs-pickerLabel' }, label),
        ),
        h(
          'dialog',
          {
            ref: dialogRef,
            className: 'rs-pickerDialog',
            'aria-label': t('picker.title'),
            onCancel: (event) => {
              event.preventDefault()
              setOpen(false)
            },
            onClose: () => {
              setOpen(false)
            },
            onClick: (event) => {
              if (event.target === event.currentTarget) setOpen(false)
            },
          },
          h(
            'div',
            { className: 'rs-pickerHead' },
            h('span', null, t('picker.title')),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-pickerClose',
                'aria-label': t('dismiss'),
                title: t('dismiss'),
                onClick: () => setOpen(false),
              },
              '×',
            ),
          ),
          h(
            'div',
            { className: 'rs-pickerBody' },
            servers.length === 0
              ? h('div', { className: 'rs-pickerEmpty' }, t('picker.empty'))
              : servers.map((server) =>
                  h(
                    'button',
                    {
                      key: server.id,
                      type: 'button',
                      className: pendingId === server.id ? 'rs-pickerItem rs-pickerItemOn' : 'rs-pickerItem',
                      'aria-pressed': pendingId === server.id ? 'true' : 'false',
                      onClick: () => setPendingId(server.id),
                    },
                    h('span', {
                      className: server.connected === true ? 'rs-pickerDot rs-pickerDotOn' : 'rs-pickerDot',
                    }),
                    h('span', { className: 'rs-pickerItemLabel' }, labelOf(server)),
                    h(
                      'span',
                      { className: 'rs-pickerItemAddress' },
                      `${server.username}@${server.host}:${String(server.port)}`,
                    ),
                    pendingId === server.id ? h('span', { className: 'rs-pickerItemCheck' }, '✓') : null,
                  ),
                ),
          ),
          error === null ? null : h('div', { className: 'rs-pickerEmpty', role: 'alert' }, error),
          h(
            'div',
            { className: 'rs-pickerFooter' },
            h('span', { className: 'rs-pickerNote' }, note),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              { type: 'button', className: 'rs-pickerBtn', disabled: busy, onClick: () => void apply('') },
              t('picker.clear'),
            ),
            h(
              'button',
              { type: 'button', className: 'rs-pickerBtn', onClick: () => setOpen(false) },
              t('picker.cancel'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-pickerBtn rs-pickerBtnPrimary',
                disabled: busy || pendingId === '',
                onClick: () => void apply(pendingId),
              },
              busy ? '…' : t('picker.apply'),
            ),
          ),
        ),
      )
    }

    /**
     * Full-page Xterminal-style remote server workbench.
     * @param props - Harness context, bound translator, and Host caller.
     * @returns the workbench element tree.
     */
    function WorkbenchPage({ ctx, t, call }) {
      const [servers, setServers] = useState([])
      const [ssh, setSsh] = useState(null)
      const [loading, setLoading] = useState(true)
      const [stateLoaded, setStateLoaded] = useState(false)
      const [error, setError] = useState(null)
      const [filter, setFilter] = useState('')
      const [tabIds, setTabIds] = useState(() => readStoredList(TABS_KEY).filter((value) => typeof value === 'string'))
      const [activeTabId, setActiveTabId] = useState(() => {
        const storedTabs = readStoredList(TABS_KEY).filter((value) => typeof value === 'string')
        const storedSelected = readStoredString(SELECTED_KEY)
        if (storedSelected !== null && storedTabs.includes(storedSelected)) return storedSelected
        return storedTabs[0] ?? null
      })
      const [dockOpen, setDockOpen] = useState(true)
      const [revision, setRevision] = useState(0)
      const [detached, setDetached] = useState(false)
      const [terminalFocused, setTerminalFocused] = useState(false)
      const [newMenuOpen, setNewMenuOpen] = useState(false)
      const [addOpen, setAddOpen] = useState(false)
      const [draft, setDraft] = useState(emptyDraft)
      const [addBusy, setAddBusy] = useState(false)
      const [addError, setAddError] = useState(null)
      const [fieldErrors, setFieldErrors] = useState({})
      const [busyAction, setBusyAction] = useState(null)
      const [armedRemove, setArmedRemove] = useState(null)
      const [lastTest, setLastTest] = useState(null)
      const [fileState, setFileState] = useState({
        status: 'idle',
        tabId: null,
        path: '',
        parent: null,
        home: '',
        entries: [],
        error: null,
      })
      const [fileSelected, setFileSelected] = useState(null)
      const [filePrompt, setFilePrompt] = useState(null)
      const [fileBusy, setFileBusy] = useState(null)
      const [fileProgress, setFileProgress] = useState(null)
      const [fileError, setFileError] = useState(null)
      const [, setLocaleRevision] = useState(0)

      const mounted = useRef(true)
      const terminals = useRef(new Map())
      const activeTabRef = useRef(activeTabId)
      const tabsRef = useRef(tabIds)
      const serversRef = useRef(servers)
      const revisionRaf = useRef(null)
      const terminalBodyRef = useRef(null)
      const terminalInputRef = useRef(null)
      const stickToBottom = useRef(true)
      const fileSeq = useRef(0)
      const lastPathByTab = useRef(new Map())
      const uploadInputRef = useRef(null)
      const inputChain = useRef(Promise.resolve())
      const timers = useRef(new Set())
      const tabsInitialized = useRef(false)
      const composing = useRef(false)

      activeTabRef.current = activeTabId
      tabsRef.current = tabIds
      serversRef.current = servers

      const sshDown = ssh !== null && ssh.available === false
      const sshAvailable = !sshDown
      const sshErrorText = ssh !== null && typeof ssh.error === 'string' ? ssh.error : ''

      useEffect(() => ctx.locale.subscribe(() => setLocaleRevision((value) => value + 1)), [ctx])

      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
          if (revisionRaf.current !== null) {
            window.cancelAnimationFrame(revisionRaf.current)
            revisionRaf.current = null
          }
          for (const timer of timers.current) window.clearTimeout(timer)
          timers.current.clear()
          for (const terminal of terminals.current.values()) {
            terminal.disposed = true
            terminal.generation += 1
            if (terminal.abort !== null) {
              terminal.abort.abort()
              terminal.abort = null
            }
          }
        }
      }, [])

      /**
       * Read or create the mutable terminal state for one tab.
       * @param tabId - server id serving as the tab id.
       * @returns the terminal state.
       */
      function ensureTerminal(tabId) {
        let terminal = terminals.current.get(tabId)
        if (terminal !== undefined) return terminal
        terminal = {
          lines: [[]],
          cursor: 0,
          shellId: null,
          status: 'idle',
          error: null,
          exitCode: null,
          signal: null,
          abort: null,
          generation: 0,
          starting: false,
          disposed: false,
          cols: 80,
          rows: 24,
          lastSize: null,
          host: '',
          username: '',
        }
        terminals.current.set(tabId, terminal)
        return terminal
      }

      /**
       * Measure the terminal body into approximate character cells.
       * @returns clamped cols/rows for the PTY.
       */
      function measureTerminalSize() {
        const element = terminalBodyRef.current
        if (element === null) return { cols: 80, rows: 24 }
        const width = Math.max(0, element.clientWidth - TERMINAL_PAD_X)
        const height = Math.max(0, element.clientHeight - TERMINAL_PAD_Y)
        return {
          cols: Math.min(MAX_COLS, Math.max(MIN_COLS, Math.floor(width / CELL_WIDTH))),
          rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.floor(height / CELL_HEIGHT))),
        }
      }

      const scheduleRender = useCallback(() => {
        if (revisionRaf.current !== null) return
        revisionRaf.current = window.requestAnimationFrame(() => {
          revisionRaf.current = null
          if (mounted.current) setRevision((value) => value + 1)
        })
      }, [])

      const refresh = useCallback(async () => {
        try {
          const value = await call('state')
          if (!mounted.current) return
          setServers(value !== null && typeof value === 'object' && Array.isArray(value.servers) ? value.servers : [])
          setSsh(value !== null && typeof value === 'object' && value.ssh !== undefined && value.ssh !== null ? value.ssh : null)
          setLoading(false)
          setStateLoaded(true)
        } catch (failure) {
          if (!mounted.current) return
          setLoading(false)
          setError(messageOf(failure))
        }
      }, [call])

      const startStream = useCallback(
        async (tabId, shellId) => {
          const terminal = ensureTerminal(tabId)
          if (terminal.abort !== null) {
            terminal.abort.abort()
            terminal.abort = null
          }
          const controller = new AbortController()
          const generation = terminal.generation + 1
          terminal.generation = generation
          terminal.abort = controller
          terminal.lines = [[]]
          terminal.cursor = 0
          terminal.status = 'streaming'
          terminal.error = null
          terminal.exitCode = null
          terminal.signal = null
          scheduleRender()

          let response
          try {
            response = await fetch(ROUTE_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ endpoint: 'shellStream', payload: { shellId } }),
              signal: controller.signal,
            })
          } catch (failure) {
            if (controller.signal.aborted || generation !== terminal.generation) return
            terminal.status = 'error'
            terminal.error = messageOf(failure)
            scheduleRender()
            return
          }

          if (response.ok !== true) {
            let message = t('error.badResponse', { status: response.status })
            try {
              const envelope = await response.json()
              if (envelope !== null && typeof envelope === 'object' && envelope.error !== undefined) {
                message = String(envelope.error.message ?? message)
              }
            } catch {
              /* keep the status fallback */
            }
            if (generation !== terminal.generation) return
            terminal.status = 'error'
            terminal.error = message
            scheduleRender()
            return
          }
          if (response.body === null) {
            if (generation !== terminal.generation) return
            terminal.status = 'error'
            terminal.error = t('error.streamClosed')
            scheduleRender()
            return
          }

          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''

          const consumeLine = (line) => {
            if (generation !== terminal.generation) return
            const trimmed = line.trim()
            if (trimmed === '') return
            let frame
            try {
              frame = JSON.parse(trimmed)
            } catch {
              return
            }
            if (frame === null || typeof frame !== 'object') return
            if (frame.type === 'output') {
              applyTerminalChunk(terminal, typeof frame.data === 'string' ? frame.data : '')
              scheduleRender()
              return
            }
            if (frame.type === 'exit') {
              terminal.status = 'exited'
              terminal.exitCode = typeof frame.exitCode === 'number' ? frame.exitCode : null
              terminal.signal = typeof frame.signal === 'string' ? frame.signal : null
              terminal.shellId = null
              scheduleRender()
              return
            }
            if (frame.type === 'error') {
              terminal.status = 'error'
              terminal.error = typeof frame.message === 'string' ? frame.message : t('error.streamClosed')
              terminal.shellId = null
              scheduleRender()
            }
          }

          try {
            for (;;) {
              const read = await reader.read()
              if (read.done === true) break
              if (generation !== terminal.generation) {
                try {
                  await reader.cancel()
                } catch {
                  /* the stream is already gone */
                }
                return
              }
              buffer += decoder.decode(read.value, { stream: true })
              let index
              while ((index = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, index)
                buffer = buffer.slice(index + 1)
                consumeLine(line)
              }
            }
            buffer += decoder.decode()
            if (buffer !== '') consumeLine(buffer)
            if (generation === terminal.generation && terminal.status === 'streaming') {
              terminal.status = 'exited'
              terminal.shellId = null
              scheduleRender()
            }
          } catch (failure) {
            if (controller.signal.aborted || generation !== terminal.generation) return
            terminal.status = 'error'
            terminal.error = messageOf(failure)
            scheduleRender()
          } finally {
            if (terminal.abort === controller) terminal.abort = null
          }
        },
        [call, scheduleRender, t],
      )

      const startSession = useCallback(
        async (tabId) => {
          const terminal = ensureTerminal(tabId)
          if (terminal.starting || terminal.disposed) return
          const size = measureTerminalSize()
          terminal.starting = true
          terminal.status = 'starting'
          terminal.error = null
          terminal.exitCode = null
          terminal.signal = null
          scheduleRender()
          let shellId = null
          try {
            const value = await call('shellStart', { id: tabId, cols: size.cols, rows: size.rows })
            shellId = value !== null && typeof value === 'object' && typeof value.shellId === 'string' ? value.shellId : null
            if (terminal.disposed) {
              if (shellId !== null) void call('shellClose', { shellId }).catch(() => {})
              return
            }
            if (!mounted.current) return
            if (shellId === null) throw new Error(t('error.shellStart'))
            terminal.shellId = shellId
            terminal.host = value !== null && typeof value === 'object' && typeof value.host === 'string' ? value.host : ''
            terminal.username =
              value !== null && typeof value === 'object' && typeof value.username === 'string' ? value.username : ''
            terminal.cols = size.cols
            terminal.rows = size.rows
            terminal.starting = false
            terminal.lastSize = size
            void refresh()
            if (activeTabRef.current !== tabId) {
              terminal.status = 'idle'
              scheduleRender()
              return
            }
            const currentSize = measureTerminalSize()
            terminal.cols = currentSize.cols
            terminal.rows = currentSize.rows
            terminal.lastSize = currentSize
            void call('shellResize', { shellId, cols: currentSize.cols, rows: currentSize.rows }).catch(() => {})
            await startStream(tabId, shellId)
          } catch (failure) {
            if (!mounted.current) return
            terminal.status = 'error'
            terminal.error = messageOf(failure)
            scheduleRender()
          } finally {
            terminal.starting = false
            scheduleRender()
          }
        },
        [call, refresh, scheduleRender, startStream, t],
      )

      useEffect(() => {
        void refresh()
      }, [refresh])

      useEffect(() => {
        if (!stateLoaded) return
        const known = new Set(servers.map((server) => server.id))
        if (!tabsInitialized.current) {
          tabsInitialized.current = true
          const storedTabs = readStoredList(TABS_KEY).filter((value) => typeof value === 'string' && known.has(value))
          const storedSelected = readStoredString(SELECTED_KEY)
          setTabIds(storedTabs)
          setActiveTabId(storedSelected !== null && storedTabs.includes(storedSelected) ? storedSelected : (storedTabs[0] ?? null))
          return
        }
        const currentTabs = tabsRef.current
        const nextTabs = currentTabs.filter((tabId) => known.has(tabId))
        if (nextTabs.length !== currentTabs.length) setTabIds(nextTabs)
        for (const tabId of [...terminals.current.keys()]) {
          if (known.has(tabId)) continue
          const terminal = terminals.current.get(tabId)
          if (terminal !== undefined) {
            terminal.disposed = true
            terminal.generation += 1
            if (terminal.abort !== null) {
              terminal.abort.abort()
              terminal.abort = null
            }
          }
          terminals.current.delete(tabId)
        }
        if (activeTabRef.current !== null && known.has(activeTabRef.current) === false) {
          setActiveTabId(nextTabs[0] ?? null)
        }
      }, [stateLoaded, servers])

      useEffect(() => {
        writeStoredList(TABS_KEY, tabIds)
      }, [tabIds])

      useEffect(() => {
        writeStoredString(SELECTED_KEY, activeTabId)
      }, [activeTabId])

      useEffect(() => {
        if (!stateLoaded) return
        for (const [tabId, terminal] of terminals.current) {
          if (tabId === activeTabId) continue
          if (terminal.abort === null) continue
          terminal.abort.abort()
          terminal.abort = null
          terminal.generation += 1
          terminal.status = terminal.shellId === null ? 'idle' : 'paused'
        }
        if (activeTabId === null) {
          scheduleRender()
          return
        }
        if (serversRef.current.some((server) => server.id === activeTabId) === false) return
        const terminal = ensureTerminal(activeTabId)
        stickToBottom.current = true
        setDetached(false)
        scheduleRender()
        if (terminal.shellId === null) {
          if (terminal.starting === false) void startSession(activeTabId)
        } else if (terminal.abort === null) {
          void startStream(activeTabId, terminal.shellId)
        }
        if (terminalInputRef.current !== null) terminalInputRef.current.focus()
      }, [activeTabId, scheduleRender, startSession, startStream, stateLoaded])

      const openTab = useCallback((serverId) => {
        if (typeof serverId !== 'string' || serverId === '') return
        setNewMenuOpen(false)
        setArmedRemove(null)
        setTabIds((current) => (current.includes(serverId) ? current : [...current, serverId]))
        setActiveTabId(serverId)
      }, [])

      const closeTab = useCallback(
        (serverId) => {
          const terminal = terminals.current.get(serverId)
          if (terminal !== undefined) {
            terminal.disposed = true
            terminal.generation += 1
            if (terminal.abort !== null) {
              terminal.abort.abort()
              terminal.abort = null
            }
            const shellId = terminal.shellId
            terminal.shellId = null
            if (shellId !== null) void call('shellClose', { shellId }).catch(() => {})
            terminals.current.delete(serverId)
          }
          const currentTabs = tabsRef.current
          const index = currentTabs.indexOf(serverId)
          const nextTabs = currentTabs.filter((tabId) => tabId !== serverId)
          setTabIds(nextTabs)
          if (activeTabRef.current === serverId) {
            setActiveTabId(nextTabs[Math.min(index, nextTabs.length - 1)] ?? null)
          }
        },
        [call],
      )

      const reconnectActive = useCallback(() => {
        const tabId = activeTabRef.current
        if (tabId === null) return
        const terminal = ensureTerminal(tabId)
        if (terminal.starting) return
        terminal.disposed = false
        if (terminal.abort !== null) {
          terminal.abort.abort()
          terminal.abort = null
        }
        terminal.generation += 1
        const shellId = terminal.shellId
        terminal.shellId = null
        terminal.starting = false
        if (shellId !== null) void call('shellClose', { shellId }).catch(() => {})
        terminal.status = 'idle'
        terminal.error = null
        terminal.exitCode = null
        terminal.signal = null
        scheduleRender()
        void startSession(tabId)
      }, [call, scheduleRender, startSession])

      const sendResizeForActive = useCallback(() => {
        const tabId = activeTabRef.current
        if (tabId === null) return
        const terminal = terminals.current.get(tabId)
        if (terminal === undefined || terminal.shellId === null) return
        const size = measureTerminalSize()
        if (
          terminal.lastSize !== null &&
          terminal.lastSize.cols === size.cols &&
          terminal.lastSize.rows === size.rows
        ) {
          return
        }
        terminal.lastSize = size
        terminal.cols = size.cols
        terminal.rows = size.rows
        void call('shellResize', { shellId: terminal.shellId, cols: size.cols, rows: size.rows }).catch(() => {})
      }, [call])

      useEffect(() => {
        if (activeTabId === null) return undefined
        if (typeof ResizeObserver !== 'function') return undefined
        const element = terminalBodyRef.current
        if (element === null) return undefined
        const observer = new ResizeObserver(() => sendResizeForActive())
        observer.observe(element)
        return () => observer.disconnect()
      }, [activeTabId, sendResizeForActive])

      useEffect(() => {
        const element = terminalBodyRef.current
        if (element !== null && stickToBottom.current) element.scrollTop = element.scrollHeight
      }, [revision, activeTabId])

      const queueInput = useCallback(
        (data) => {
          if (typeof data !== 'string' || data === '') return
          const tabId = activeTabRef.current
          if (tabId === null) return
          const terminal = terminals.current.get(tabId)
          if (terminal === undefined || terminal.shellId === null) return
          if (terminal.status === 'exited' || terminal.status === 'error' || terminal.status === 'disconnected') return
          const shellId = terminal.shellId
          inputChain.current = inputChain.current
            .then(() => {
              if (!mounted.current) return undefined
              return call('shellInput', { shellId, data })
            })
            .catch((failure) => {
              if (!mounted.current) return
              const message = messageOf(failure)
              if (activeTabRef.current === tabId) setError(message)
              terminal.status = 'error'
              terminal.error = message
              scheduleRender()
            })
        },
        [call, scheduleRender],
      )

      const onTerminalKeyDown = useCallback(
        (event) => {
          if (event.isComposing || composing.current || event.keyCode === 229) return
          const modifier = event.ctrlKey || event.metaKey
          if (modifier && !event.shiftKey) {
            const key = event.key.toLowerCase()
            if (key === 'c') {
              const selection = window.getSelection()
              if (selection !== null && selection.toString() !== '') return
              event.preventDefault()
              queueInput('\x03')
              return
            }
            if (key === 'v') return
            const control = {
              a: '\x01',
              d: '\x04',
              k: '\x0b',
              l: '\x0c',
              u: '\x15',
              w: '\x17',
              z: '\x1a',
            }
            if (Object.prototype.hasOwnProperty.call(control, key)) {
              event.preventDefault()
              queueInput(control[key])
            }
            return
          }
          if (modifier) return
          if (event.key === 'Enter') {
            event.preventDefault()
            queueInput('\r')
            return
          }
          if (event.key === 'Backspace') {
            event.preventDefault()
            queueInput('\x7f')
            return
          }
          if (event.key === 'Tab') {
            event.preventDefault()
            queueInput(event.shiftKey ? '\x1b[Z' : '\t')
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            queueInput('\x1b')
            return
          }
          if (Object.prototype.hasOwnProperty.call(SHELL_KEYS, event.key)) {
            event.preventDefault()
            queueInput(SHELL_KEYS[event.key])
            return
          }
          if (event.key.length === 1) {
            event.preventDefault()
            queueInput(event.key)
          }
        },
        [queueInput],
      )

      const onTerminalPaste = useCallback(
        (event) => {
          const clipboard = event.clipboardData
          if (clipboard === null || clipboard === undefined) return
          const text = clipboard.getData('text')
          if (text === '') return
          event.preventDefault()
          queueInput(text.replace(/\r\n/gu, '\r').replace(/\n/gu, '\r'))
        },
        [queueInput],
      )

      const loadFiles = useCallback(
        async (tabId, path) => {
          const request = fileSeq.current + 1
          fileSeq.current = request
          setFileSelected(null)
          setFilePrompt(null)
          setFileError(null)
          setFileBusy(null)
          setFileProgress(null)
          setFileState({
            status: 'loading',
            tabId,
            path: typeof path === 'string' ? path : '',
            parent: null,
            home: '',
            entries: [],
            error: null,
          })
          try {
            const payload = { id: tabId }
            if (typeof path === 'string' && path !== '') payload.path = path
            const value = await call('files', payload)
            if (!mounted.current || request !== fileSeq.current) return
            const resolved = value !== null && typeof value === 'object' && typeof value.path === 'string' ? value.path : ''
            setFileState({
              status: 'ready',
              tabId,
              path: resolved,
              parent:
                value !== null && typeof value === 'object' && typeof value.parent === 'string'
                  ? value.parent
                  : null,
              home: value !== null && typeof value === 'object' && typeof value.home === 'string' ? value.home : '',
              entries:
                value !== null && typeof value === 'object' && Array.isArray(value.entries) ? value.entries : [],
              error: null,
            })
            if (resolved !== '') lastPathByTab.current.set(tabId, resolved)
          } catch (failure) {
            if (!mounted.current || request !== fileSeq.current) return
            setFileState({
              status: 'error',
              tabId,
              path: typeof path === 'string' ? path : '',
              parent: null,
              home: '',
              entries: [],
              error: messageOf(failure),
            })
          }
        },
        [call],
      )

      useEffect(() => {
        if (!stateLoaded || !dockOpen || activeTabId === null) return
        const saved = lastPathByTab.current.get(activeTabId)
        void loadFiles(activeTabId, typeof saved === 'string' && saved !== '' ? saved : undefined)
      }, [activeTabId, dockOpen, stateLoaded, loadFiles])

      const openPath = useCallback(
        (path) => {
          if (activeTabId === null) return
          setFileSelected(null)
          setFilePrompt(null)
          void loadFiles(activeTabId, path)
        },
        [activeTabId, loadFiles],
      )

      const goHome = useCallback(() => {
        if (activeTabId === null) return
        setFileSelected(null)
        setFilePrompt(null)
        void loadFiles(activeTabId, undefined)
      }, [activeTabId, loadFiles])

      const refreshFiles = useCallback(() => {
        if (activeTabId === null) return
        const saved = fileState.tabId === activeTabId && fileState.path !== '' ? fileState.path : lastPathByTab.current.get(activeTabId)
        void loadFiles(activeTabId, typeof saved === 'string' && saved !== '' ? saved : undefined)
      }, [activeTabId, fileState.path, fileState.tabId, loadFiles])

      const goParent = useCallback(() => {
        if (activeTabId === null || fileState.parent === null) return
        openPath(fileState.parent)
      }, [activeTabId, fileState.parent, openPath])

      const triggerUpload = useCallback(() => {
        if (uploadInputRef.current !== null) uploadInputRef.current.click()
      }, [])

      const onUploadPicked = useCallback(
        async (event) => {
          const files = event.target.files
          const file = files !== null && files !== undefined && files.length > 0 ? files[0] : null
          event.target.value = ''
          if (file === null || activeTabId === null || fileState.status !== 'ready' || fileBusy !== null) return
          if (file.size > MAX_UPLOAD_BYTES) {
            setFileError(t('files.uploadTooLarge'))
            return
          }
          const tabId = activeTabId
          const targetPath = fileState.path
          setFileBusy('upload')
          setFileError(null)
          setFileProgress({ name: file.name, percent: 0 })
          try {
            const base64 = await readFileAsBase64(file, (percent) => {
              if (mounted.current && activeTabRef.current === tabId) {
                setFileProgress({ name: file.name, percent })
              }
            })
            if (!mounted.current) return
            await call('fileUpload', {
              id: tabId,
              path: targetPath,
              name: file.name,
              contentBase64: base64,
            })
            if (!mounted.current) return
            if (activeTabRef.current === tabId) {
              setFileSelected(null)
              await loadFiles(tabId, targetPath)
            }
          } catch (failure) {
            if (mounted.current && activeTabRef.current === tabId) setFileError(messageOf(failure))
          } finally {
            if (mounted.current) {
              setFileBusy(null)
              setFileProgress(null)
            }
          }
        },
        [activeTabId, call, fileBusy, fileState.path, fileState.status, loadFiles, t],
      )

      const downloadSelected = useCallback(async () => {
        if (activeTabId === null || fileSelected === null || fileSelected.type !== 'file' || fileBusy !== null) return
        const tabId = activeTabId
        const entry = fileSelected
        setFileBusy('download')
        setFileError(null)
        setFileProgress({ name: entry.name, percent: null })
        try {
          const value = await call('fileDownload', { id: tabId, path: entry.path })
          if (!mounted.current) return
          const name = value !== null && typeof value === 'object' && typeof value.name === 'string' && value.name !== ''
            ? value.name
            : entry.name
          const content = value !== null && typeof value === 'object' ? outputText(value.contentBase64) : ''
          const blob = new Blob([base64ToBytes(content)], { type: 'application/octet-stream' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = name
          anchor.click()
          const timer = window.setTimeout(() => {
            URL.revokeObjectURL(url)
            timers.current.delete(timer)
          }, 1500)
          timers.current.add(timer)
        } catch (failure) {
          if (mounted.current && activeTabRef.current === tabId) setFileError(messageOf(failure))
        } finally {
          if (mounted.current) {
            setFileBusy(null)
            setFileProgress(null)
          }
        }
      }, [activeTabId, call, fileBusy, fileSelected, t])

      const startFilePrompt = useCallback(
        (kind) => {
          if (kind === 'mkdir') {
            setFilePrompt({ kind, value: '', entry: null })
            return
          }
          if (fileSelected === null) return
          setFilePrompt({
            kind,
            value: kind === 'rename' ? fileSelected.name : '',
            entry: fileSelected,
          })
        },
        [fileSelected],
      )

      const submitFilePrompt = useCallback(async () => {
        if (activeTabId === null || filePrompt === null || fileBusy !== null) return
        const tabId = activeTabId
        const kind = filePrompt.kind
        const targetPath = fileState.path
        setFileError(null)
        try {
          if (kind === 'mkdir' || kind === 'rename') {
            const name = filePrompt.value.trim()
            if (name === '') {
              setFileError(t('files.nameRequired'))
              return
            }
            if (name.includes('/') || name === '.' || name === '..') {
              setFileError(t('files.nameInvalid'))
              return
            }
            setFileBusy(kind)
            if (kind === 'mkdir') {
              await call('fileMkdir', { id: tabId, path: joinRemotePath(targetPath, name) })
            } else {
              await call('fileRename', { id: tabId, path: filePrompt.entry.path, newName: name })
            }
          } else {
            setFileBusy('delete')
            await call('fileDelete', { id: tabId, path: filePrompt.entry.path, type: filePrompt.entry.type })
          }
          if (!mounted.current) return
          setFilePrompt(null)
          setFileSelected(null)
          if (activeTabRef.current === tabId) await loadFiles(tabId, targetPath === '' ? undefined : targetPath)
        } catch (failure) {
          if (mounted.current && activeTabRef.current === tabId) setFileError(messageOf(failure))
        } finally {
          if (mounted.current) setFileBusy(null)
        }
      }, [activeTabId, call, fileBusy, filePrompt, fileState.path, loadFiles, t])

      const testActive = useCallback(async () => {
        if (activeTabId === null || busyAction !== null) return
        const id = activeTabId
        setBusyAction(`test:${id}`)
        setError(null)
        try {
          const value = await call('test', { id })
          if (!mounted.current) return
          setLastTest({ id, latencyMs: Number(value?.latencyMs ?? 0) })
          await refresh()
        } catch (failure) {
          if (mounted.current) {
            setLastTest(null)
            setError(messageOf(failure))
          }
        } finally {
          if (mounted.current) setBusyAction(null)
        }
      }, [activeTabId, busyAction, call, refresh])

      const disconnectActive = useCallback(async () => {
        if (activeTabId === null || busyAction !== null) return
        const id = activeTabId
        setBusyAction(`disconnect:${id}`)
        setError(null)
        try {
          await call('disconnect', { id })
          if (!mounted.current) return
          const terminal = terminals.current.get(id)
          if (terminal !== undefined) {
            if (terminal.abort !== null) {
              terminal.abort.abort()
              terminal.abort = null
            }
            terminal.generation += 1
            const shellId = terminal.shellId
            terminal.shellId = null
            terminal.status = 'disconnected'
            terminal.error = null
            terminal.exitCode = null
            terminal.signal = null
            scheduleRender()
            if (shellId !== null) void call('shellClose', { shellId }).catch(() => {})
          }
          await refresh()
        } catch (failure) {
          if (mounted.current) setError(messageOf(failure))
        } finally {
          if (mounted.current) setBusyAction(null)
        }
      }, [activeTabId, busyAction, call, refresh, scheduleRender])

      const removeServer = useCallback(
        async (serverId) => {
          if (armedRemove !== serverId) {
            setArmedRemove(serverId)
            return
          }
          if (busyAction !== null) return
          setBusyAction(`remove:${serverId}`)
          setError(null)
          try {
            await call('remove', { id: serverId })
            if (!mounted.current) return
            setArmedRemove(null)
            closeTab(serverId)
            await refresh()
          } catch (failure) {
            if (mounted.current) setError(messageOf(failure))
          } finally {
            if (mounted.current) setBusyAction(null)
          }
        },
        [armedRemove, busyAction, call, closeTab, refresh],
      )

      const openAddModal = useCallback(() => {
        setNewMenuOpen(false)
        setArmedRemove(null)
        setDraft(emptyDraft())
        setAddError(null)
        setFieldErrors({})
        setAddOpen(true)
      }, [])

      const closeAddModal = useCallback(() => {
        if (addBusy) return
        setAddOpen(false)
        setDraft(emptyDraft())
        setAddError(null)
        setFieldErrors({})
      }, [addBusy])

      const updateDraft = useCallback((patch) => {
        setDraft((current) => ({ ...current, ...patch }))
        setFieldErrors({})
        setAddError(null)
      }, [])

      useEffect(() => {
        if (!addOpen) return undefined
        const handleKeyDown = (event) => {
          if (event.key !== 'Escape' || addBusy) return
          event.preventDefault()
          setAddOpen(false)
          setDraft(emptyDraft())
          setAddError(null)
          setFieldErrors({})
        }
        document.addEventListener('keydown', handleKeyDown)
        return () => document.removeEventListener('keydown', handleKeyDown)
      }, [addOpen, addBusy])

      const submitAdd = useCallback(
        async (event) => {
          event.preventDefault()
          if (addBusy) return
          const errors = draftErrors(t, draft)
          if (Object.keys(errors).length > 0) {
            setFieldErrors(errors)
            return
          }
          setAddBusy(true)
          setAddError(null)
          setFieldErrors({})
          try {
            const payload = { host: draft.host.trim(), username: draft.username.trim(), auth: draft.auth }
            const label = draft.label.trim()
            if (label !== '') payload.label = label
            const portText = draft.port.trim()
            if (portText !== '') payload.port = Number(portText)
            if (draft.auth === 'password') {
              payload.password = draft.password
            } else {
              const keyPath = draft.keyPath.trim()
              const privateKey = draft.privateKey.trim()
              if (keyPath !== '') payload.keyPath = keyPath
              if (privateKey !== '') payload.privateKey = privateKey
              if (draft.passphrase !== '') payload.passphrase = draft.passphrase
            }
            const value = await call('add', payload)
            if (!mounted.current) return
            const serverId =
              value !== null && typeof value === 'object' && value.server !== null && typeof value.server === 'object'
                ? value.server.id
                : null
            setAddOpen(false)
            setDraft(emptyDraft())
            await refresh()
            if (typeof serverId === 'string' && serverId !== '') openTab(serverId)
          } catch (failure) {
            if (mounted.current) setAddError(messageOf(failure))
          } finally {
            if (mounted.current) setAddBusy(false)
          }
        },
        [addBusy, call, draft, openTab, refresh, t],
      )

      function focusTerminal() {
        const selection = window.getSelection()
        if (selection !== null && selection.toString() !== '') return
        if (terminalInputRef.current !== null) terminalInputRef.current.focus()
      }

      function onTerminalScroll(event) {
        const element = event.currentTarget
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight
        const nearBottom = distance <= 24
        stickToBottom.current = nearBottom
        setDetached((current) => (current === !nearBottom ? current : !nearBottom))
      }

      function jumpToBottom() {
        const element = terminalBodyRef.current
        stickToBottom.current = true
        setDetached(false)
        if (element !== null) element.scrollTop = element.scrollHeight
        if (terminalInputRef.current !== null) terminalInputRef.current.focus()
      }

      function clearTerminal() {
        const tabId = activeTabRef.current
        if (tabId === null) return
        const terminal = ensureTerminal(tabId)
        terminal.lines = [[]]
        terminal.cursor = 0
        scheduleRender()
        if (terminalInputRef.current !== null) terminalInputRef.current.focus()
      }

      const activeServer = useMemo(
        () => servers.find((server) => server.id === activeTabId) ?? null,
        [servers, activeTabId],
      )
      const openTabs = useMemo(
        () =>
          tabIds
            .map((tabId) => servers.find((server) => server.id === tabId))
            .filter((server) => server !== undefined),
        [servers, tabIds],
      )
      const closedServers = useMemo(
        () => servers.filter((server) => tabIds.includes(server.id) === false),
        [servers, tabIds],
      )
      const filteredServers = useMemo(() => {
        const query = filter.trim().toLowerCase()
        if (query === '') return servers
        return servers.filter((server) => {
          const label = labelOf(server).toLowerCase()
          const host = typeof server.host === 'string' ? server.host.toLowerCase() : ''
          const username = typeof server.username === 'string' ? server.username.toLowerCase() : ''
          return label.includes(query) || host.includes(query) || username.includes(query)
        })
      }, [servers, filter])
      const activeTerminal = activeTabId === null ? null : (terminals.current.get(activeTabId) ?? null)
      const renderedLines = useMemo(() => {
        if (activeTerminal === null) return []
        return activeTerminal.lines.map((line) => line.join(''))
      }, [activeTabId, revision, activeTerminal])
      const localeLabel = localeLabelOf(ctx, t)

      function terminalStatusOf() {
        if (activeTerminal === null) return 'starting'
        return typeof activeTerminal.status === 'string' ? activeTerminal.status : 'idle'
      }

      function terminalStateLabel(status) {
        if (status === 'streaming' || status === 'paused') return t('terminal.statusConnected')
        if (status === 'error') return t('terminal.statusError')
        if (status === 'exited') return t('terminal.statusExited')
        if (status === 'disconnected') return t('terminal.statusDisconnected')
        return t('terminal.statusConnecting')
      }

      function terminalStateClass(status) {
        if (status === 'streaming' || status === 'paused') return 'rs-termStateDot rs-termStateOn'
        if (status === 'error') return 'rs-termStateDot rs-termStateError'
        if (status === 'starting' || status === 'idle') return 'rs-termStateDot rs-termStateWarn'
        return 'rs-termStateDot'
      }

      function typeLabel(type) {
        if (type === 'dir') return t('files.typeDir')
        if (type === 'link') return t('files.typeLink')
        if (type === 'other') return t('files.typeOther')
        return t('files.typeFile')
      }

      function renderTerminalLine(text, index, isLast) {
        const diagnostic = DIAGNOSTIC_ERROR.test(text)
        const warning = diagnostic === false && DIAGNOSTIC_WARN.test(text)
        const promptMatch = diagnostic || warning ? null : PROMPT_PATTERN.exec(text)
        const className = diagnostic ? 'rs-termLine rs-termErr' : warning ? 'rs-termLine rs-termWarn' : 'rs-termLine'
        const children = []
        if (promptMatch !== null) {
          children.push(h('span', { key: 'prompt', className: 'rs-termPrompt' }, promptMatch[0]))
          const rest = text.slice(promptMatch[0].length)
          if (rest !== '') children.push(h('span', { key: 'text', className: 'rs-termPlain' }, rest))
        } else {
          children.push(h('span', { key: 'text', className: 'rs-termPlain' }, text))
        }
        if (isLast && terminalFocused) {
          children.push(h('span', { key: 'caret', className: 'rs-termCaret', 'aria-hidden': true }))
        }
        return h('div', { key: `term-line-${String(index)}`, className }, children)
      }

      function field(options) {
        return h(
          'label',
          { key: options.key, className: 'rs-field' },
          h('span', { className: 'rs-fieldLabel' }, options.label),
          options.input,
          options.error === undefined || options.error === null
            ? null
            : h('span', { className: 'rs-fieldError' }, options.error),
        )
      }

      function renderTabsBar() {
        return h(
          'div',
          { className: 'rs-tabsBar' },
          h(
            'div',
            { className: 'rs-brand' },
            h(PanelIcon, { size: 14 }),
            h('span', { className: 'rs-brandText' }, t('panel.title')),
          ),
          h(
            'div',
            { className: 'rs-tabsScroll' },
            openTabs.map((server) => {
              const active = activeTabId === server.id
              return h(
                'div',
                { key: server.id, className: active ? 'rs-tab rs-tabActive' : 'rs-tab' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'rs-tabMain',
                    title: labelOf(server),
                    onClick: () => openTab(server.id),
                  },
                  h('span', { className: 'rs-tabLabel' }, labelOf(server)),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'rs-tabClose',
                    title: t('tabs.close'),
                    'aria-label': t('tabs.close'),
                    onClick: (event) => {
                      event.stopPropagation()
                      closeTab(server.id)
                    },
                  },
                  '×',
                ),
              )
            }),
          ),
          h(
            'div',
            { className: 'rs-tabsActions' },
            h(
              'div',
              { className: 'rs-menuWrap' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'rs-btn rs-btnSmall rs-btnPrimary',
                  'aria-expanded': newMenuOpen ? 'true' : 'false',
                  onClick: () => setNewMenuOpen((current) => !current),
                },
                `+ ${t('tabs.new')}`,
              ),
              newMenuOpen
                ? [
                    h('button', {
                      key: 'menu-backdrop',
                      type: 'button',
                      className: 'rs-menuBackdrop',
                      'aria-label': t('dismiss'),
                      onClick: () => setNewMenuOpen(false),
                    }),
                    h(
                      'div',
                      { key: 'menu', className: 'rs-menu', role: 'menu' },
                      closedServers.length === 0
                        ? h(
                            'div',
                            { className: 'rs-menuEmpty' },
                            servers.length === 0 ? t('tabs.noServers') : t('tabs.allOpen'),
                          )
                        : closedServers.map((server) =>
                            h(
                              'button',
                              {
                                key: server.id,
                                type: 'button',
                                className: 'rs-menuItem',
                                role: 'menuitem',
                                onClick: () => openTab(server.id),
                              },
                              h('span', { className: 'rs-menuLabel' }, labelOf(server)),
                              h('span', { className: 'rs-menuAddress' }, `${server.username}@${server.host}`),
                            ),
                          ),
                    ),
                  ]
                : null,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-btn rs-btnSmall',
                title: t('panel.backToChat'),
                'aria-label': t('panel.backToChat'),
                onClick: () => ctx.layout.selectPanel(null),
              },
              '←',
            ),
          ),
        )
      }

      function renderBanners() {
        if (error === null && sshDown === false) return null
        const nodes = []
        if (error !== null) {
          nodes.push(
            h(
              'div',
              { key: 'error', className: 'rs-banner', role: 'alert' },
              h('span', { className: 'rs-bannerText' }, error),
              h(
                'button',
                {
                  type: 'button',
                  className: 'rs-iconBtn',
                  'aria-label': t('dismiss'),
                  title: t('dismiss'),
                  onClick: () => setError(null),
                },
                '×',
              ),
            ),
          )
        }
        if (sshDown) {
          nodes.push(
            h(
              'div',
              { key: 'ssh', className: 'rs-banner rs-bannerWarn', role: 'status' },
              h(
                'span',
                { className: 'rs-bannerText' },
                t('ssh.unavailable'),
                sshErrorText === '' ? null : h('span', { className: 'rs-bannerDetail' }, sshErrorText),
              ),
            ),
          )
        }
        return nodes
      }

      function renderRail() {
        return h(
          'aside',
          { className: 'rs-rail' },
          h('div', { className: 'rs-railHead' }, h('span', { className: 'rs-railTitle' }, t('servers.title'))),
          h(
            'button',
            { type: 'button', className: 'rs-addServer', onClick: openAddModal },
            `+ ${t('servers.add')}`,
          ),
          h('input', {
            className: 'rs-search',
            value: filter,
            placeholder: t('servers.searchPlaceholder'),
            'aria-label': t('servers.searchPlaceholder'),
            onChange: (event) => setFilter(event.target.value),
          }),
          h(
            'div',
            { className: 'rs-railList' },
            loading
              ? h('div', { className: 'rs-railEmpty' }, t('loading'))
              : servers.length === 0
                ? h(
                    'div',
                    { className: 'rs-railEmpty' },
                    h('p', null, t('servers.empty')),
                    h('p', { className: 'rs-railEmptyHint' }, t('servers.emptyHint')),
                  )
                : filteredServers.length === 0
                  ? h('div', { className: 'rs-railEmpty' }, t('servers.noMatch'))
                  : filteredServers.map((server) => {
                      const active = activeTabId === server.id
                      const armed = armedRemove === server.id
                      const removing = busyAction === `remove:${server.id}`
                      return h(
                        'div',
                        {
                          key: server.id,
                          className: active ? 'rs-railRow rs-railRowActive' : 'rs-railRow',
                        },
                        h('span', {
                          className: server.connected === true ? 'rs-railDot rs-railDotOn' : 'rs-railDot',
                          title: server.connected === true ? t('servers.connected') : t('servers.offline'),
                        }),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'rs-railMain',
                            title: targetOf(server),
                            onClick: () => openTab(server.id),
                          },
                          h('span', { className: 'rs-railLabel' }, labelOf(server)),
                          h('span', { className: 'rs-railAddress' }, `${server.username}@${server.host}`),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: armed ? 'rs-railRemove rs-railRemoveArmed' : 'rs-railRemove',
                            title: armed ? t('servers.confirmRemove') : t('servers.remove'),
                            'aria-label': armed ? t('servers.confirmRemove') : t('servers.remove'),
                            disabled: removing,
                            onClick: () => void removeServer(server.id),
                          },
                          removing ? '…' : armed ? t('servers.confirmRemove') : '×',
                        ),
                      )
                    }),
          ),
        )
      }

      function renderTerminalNotice(status, terminal) {
        if (status === 'streaming' || status === 'paused') return null
        if (status === 'starting' || status === 'idle') {
          return h(
            'div',
            { className: 'rs-termNotice' },
            h('span', { className: 'rs-termNoticeText' }, t('terminal.connecting')),
          )
        }
        if (status === 'disconnected') {
          return h(
            'div',
            { className: 'rs-termNotice rs-termNoticeWarn' },
            h('span', { className: 'rs-termNoticeText' }, t('terminal.disconnected')),
            h(
              'button',
              { type: 'button', className: 'rs-btn rs-btnSmall', onClick: reconnectActive },
              t('terminal.reconnect'),
            ),
          )
        }
        if (status === 'exited') {
          const detail =
            terminal !== null && terminal.exitCode !== null
              ? t('terminal.exitCode', { code: terminal.exitCode })
              : terminal !== null && terminal.signal !== null
                ? t('terminal.signal', { signal: terminal.signal })
                : ''
          return h(
            'div',
            { className: 'rs-termNotice rs-termNoticeWarn' },
            h(
              'span',
              { className: 'rs-termNoticeText' },
              detail === '' ? t('terminal.exited') : `${t('terminal.exited')} ${detail}`,
            ),
            h(
              'button',
              { type: 'button', className: 'rs-btn rs-btnSmall', onClick: reconnectActive },
              t('terminal.reconnect'),
            ),
          )
        }
        const message =
          terminal !== null && typeof terminal.error === 'string' && terminal.error !== ''
            ? terminal.error
            : t('error.streamClosed')
        return h(
          'div',
          { className: 'rs-termNotice rs-termNoticeError' },
          h('span', { className: 'rs-termNoticeText' }, t('terminal.failed', { message })),
          h(
            'button',
            { type: 'button', className: 'rs-btn rs-btnSmall', onClick: reconnectActive },
            t('terminal.reconnect'),
          ),
        )
      }

      function renderTerminal() {
        if (activeTabId === null || activeServer === null) {
          return h(
            'div',
            { className: 'rs-terminalEmpty' },
            h('p', { className: 'rs-terminalEmptyTitle' }, loading ? t('loading') : t('terminal.noSession')),
            loading ? null : h('p', { className: 'rs-terminalEmptyHint' }, t('terminal.noSessionHint')),
          )
        }
        const status = terminalStatusOf()
        const terminal = activeTerminal
        const testing = busyAction === `test:${activeServer.id}`
        const disconnecting = busyAction === `disconnect:${activeServer.id}`
        return h(
          'div',
          { className: 'rs-terminalCard' },
          h(
            'div',
            { className: 'rs-termHead' },
            h(
              'div',
              { className: 'rs-termHeadMain' },
              h('span', { className: terminalStateClass(status) }),
              h('span', { className: 'rs-termTitle', title: labelOf(activeServer) }, labelOf(activeServer)),
              h('span', { className: 'rs-termTarget', title: targetOf(activeServer) }, targetOf(activeServer)),
              h('span', { className: 'rs-termState' }, terminalStateLabel(status)),
            ),
            h(
              'div',
              { className: 'rs-termActions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'rs-btn rs-btnSmall',
                  disabled: testing || busyAction !== null || !sshAvailable,
                  title: sshAvailable ? undefined : t('ssh.unavailable'),
                  onClick: () => void testActive(),
                },
                testing ? t('terminal.testing') : t('terminal.test'),
              ),
              activeServer.connected === true
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'rs-btn rs-btnSmall',
                      disabled: disconnecting || busyAction !== null,
                      onClick: () => void disconnectActive(),
                    },
                    disconnecting ? t('terminal.disconnecting') : t('terminal.disconnect'),
                  )
                : null,
              h(
                'button',
                { type: 'button', className: 'rs-btn rs-btnSmall', onClick: clearTerminal },
                t('terminal.clear'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: dockOpen ? 'rs-btn rs-btnSmall rs-btnPrimary' : 'rs-btn rs-btnSmall',
                  'aria-pressed': dockOpen ? 'true' : 'false',
                  title: dockOpen ? t('terminal.filesHide') : t('terminal.filesShow'),
                  onClick: () => setDockOpen((current) => !current),
                },
                t('terminal.files'),
              ),
            ),
          ),
          renderTerminalNotice(status, terminal),
          h(
            'div',
            { className: 'rs-termWrap' },
            h(
              'div',
              {
                className: 'rs-termBody',
                ref: terminalBodyRef,
                onScroll: onTerminalScroll,
                onClick: focusTerminal,
              },
              renderedLines.map((line, index) => renderTerminalLine(line, index, index === renderedLines.length - 1)),
            ),
            detached
              ? h(
                  'button',
                  { type: 'button', className: 'rs-jumpChip', onClick: jumpToBottom },
                  t('terminal.backToBottom'),
                )
              : null,
            h('textarea', {
              className: 'rs-termInput',
              ref: terminalInputRef,
              defaultValue: '',
              'aria-label': t('terminal.inputLabel'),
              spellCheck: false,
              autoCapitalize: 'off',
              autoCorrect: 'off',
              onInput: (event) => {
                event.currentTarget.value = ''
              },
              onChange: () => {},
              onKeyDown: onTerminalKeyDown,
              onPaste: onTerminalPaste,
              onFocus: () => setTerminalFocused(true),
              onBlur: () => setTerminalFocused(false),
              onCompositionStart: () => {
                composing.current = true
              },
              onCompositionEnd: (event) => {
                composing.current = false
                if (typeof event.data === 'string' && event.data !== '') queueInput(event.data)
                event.currentTarget.value = ''
              },
            }),
          ),
        )
      }

      function renderCrumbs() {
        const path = fileState.tabId === activeTabId ? fileState.path : ''
        const parts = path.split('/').filter((part) => part !== '')
        const ready = fileState.tabId === activeTabId && fileState.status === 'ready'
        const nodes = []
        nodes.push(
          h(
            'button',
            {
              key: 'root',
              type: 'button',
              className: 'rs-crumb',
              title: '/',
              disabled: !ready || fileBusy !== null,
              onClick: () => openPath('/'),
            },
            '/',
          ),
        )
        if (path === '') {
          nodes.push(h('span', { key: 'home', className: 'rs-crumbSep' }, t('files.home')))
        }
        let accumulated = ''
        parts.forEach((part, index) => {
          accumulated += `/${part}`
          const target = accumulated
          if (index > 0) nodes.push(h('span', { key: `sep-${String(index)}`, className: 'rs-crumbSep' }, '/'))
          nodes.push(
            h(
              'button',
              {
                key: `part-${String(index)}`,
                type: 'button',
                className: 'rs-crumb',
                title: target,
                disabled: !ready || fileBusy !== null,
                onClick: () => openPath(target),
              },
              part,
            ),
          )
        })
        nodes.push(h('span', { key: 'spacer', className: 'rs-statusSpacer' }))
        nodes.push(
          h(
            'button',
            {
              key: 'parent',
              type: 'button',
              className: 'rs-crumb',
              title: t('files.parent'),
              disabled: !ready || fileBusy !== null || fileState.parent === null,
              onClick: goParent,
            },
            '↑',
          ),
        )
        return h('div', { className: 'rs-crumbs' }, nodes)
      }

      function renderFilePrompt() {
        if (filePrompt === null) return null
        const onPromptKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setFilePrompt(null)
        }
        if (filePrompt.kind === 'delete') {
          return h(
            'div',
            { className: 'rs-filePrompt', onKeyDown: onPromptKeyDown },
            h(
              'div',
              { className: 'rs-filePromptText' },
              t('files.deletePrompt', { name: filePrompt.entry !== null ? filePrompt.entry.name : '' }),
            ),
            h(
              'div',
              { className: 'rs-filePromptActions' },
              h(
                'button',
                { type: 'button', className: 'rs-btn rs-btnSmall', onClick: () => setFilePrompt(null) },
                t('cancel'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'rs-btn rs-btnSmall rs-btnPrimary',
                  disabled: fileBusy !== null,
                  autoFocus: true,
                  onClick: () => void submitFilePrompt(),
                },
                t('confirm'),
              ),
            ),
          )
        }
        return h(
          'div',
          { className: 'rs-filePrompt', onKeyDown: onPromptKeyDown },
          h(
            'div',
            { className: 'rs-filePromptLabel' },
            filePrompt.kind === 'mkdir' ? t('files.mkdirPrompt') : t('files.renamePrompt'),
          ),
          h('input', {
            className: 'rs-filePromptInput',
            value: filePrompt.value,
            autoFocus: true,
            spellCheck: false,
            onChange: (event) => setFilePrompt((current) => (current === null ? current : { ...current, value: event.target.value })),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submitFilePrompt()
              }
            },
          }),
          h(
            'div',
            { className: 'rs-filePromptActions' },
            h(
              'button',
              { type: 'button', className: 'rs-btn rs-btnSmall', onClick: () => setFilePrompt(null) },
              t('cancel'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-btn rs-btnSmall rs-btnPrimary',
                disabled: fileBusy !== null,
                onClick: () => void submitFilePrompt(),
              },
              t('confirm'),
            ),
          ),
        )
      }

      function renderFileBody() {
        if (
          fileState.tabId !== activeTabId ||
          fileState.status === 'idle' ||
          fileState.status === 'loading'
        ) {
          return h(
            'div',
            { className: 'rs-fileSkeleton', 'aria-busy': 'true' },
            [0, 1, 2, 3].map((index) =>
              h(
                'div',
                { key: `skeleton-${String(index)}`, className: 'rs-skeletonRow' },
                h('span', { className: 'rs-skeletonBar' }),
                h('span', { className: index % 2 === 0 ? 'rs-skeletonBar' : 'rs-skeletonBar rs-skeletonBarShort' }),
                h('span', { className: 'rs-skeletonBar rs-skeletonBarShort' }),
                h('span', { className: 'rs-skeletonBar rs-skeletonBarShort' }),
              ),
            ),
          )
        }
        if (fileState.status === 'error') {
          return h(
            'div',
            { className: 'rs-fileEmpty' },
            h('p', { className: 'rs-fileEmptyText' }, t('files.error', { message: fileState.error ?? '' })),
            h(
              'div',
              { className: 'rs-fileEmptyActions' },
              h(
                'button',
                { type: 'button', className: 'rs-btn rs-btnSmall', onClick: refreshFiles },
                t('files.retry'),
              ),
              h(
                'button',
                { type: 'button', className: 'rs-btn rs-btnSmall', onClick: goHome },
                t('files.home'),
              ),
            ),
          )
        }
        if (fileState.entries.length === 0) {
          return h(
            'div',
            { className: 'rs-fileEmpty' },
            h('p', { className: 'rs-fileEmptyText' }, t('files.empty')),
          )
        }
        const selectedPath = fileSelected !== null ? fileSelected.path : null
        return h(
          'div',
          { className: 'rs-fileList' },
          h(
            'div',
            { className: 'rs-fileHeadRow' },
            h('span'),
            h('span', null, t('files.name')),
            h('span', null, t('files.size')),
            h('span', null, t('files.modified')),
          ),
          fileState.entries.map((entry) => {
            const selected = selectedPath === entry.path
            return h(
              'button',
              {
                key: entry.path,
                type: 'button',
                className: selected ? 'rs-fileRow rs-fileRowSelected' : 'rs-fileRow',
                title: entry.name,
                onClick: () => setFileSelected(entry),
                onDoubleClick: () => {
                  if (entry.type === 'dir') openPath(entry.path)
                },
              },
              h(
                'span',
                { className: `rs-fileGlyph rs-fileGlyph-${entry.type}`, title: typeLabel(entry.type) },
                h(FileGlyph, { type: entry.type }),
              ),
              h('span', { className: 'rs-fileName' }, entry.name),
              h('span', { className: 'rs-fileSize' }, entry.type === 'dir' ? '—' : formatBytes(entry.size)),
              h('span', { className: 'rs-fileTime' }, entry.mtime === null ? '—' : formatTimestamp(entry.mtime)),
            )
          }),
        )
      }

      function renderDock() {
        if (!dockOpen || activeTabId === null) return null
        const ready = fileState.tabId === activeTabId && fileState.status === 'ready'
        const canDownload =
          ready && fileSelected !== null && fileSelected.type === 'file' && fileBusy === null
        const canEntry = ready && fileSelected !== null && fileBusy === null
        return h(
          'aside',
          { className: 'rs-dock' },
          h(
            'div',
            { className: 'rs-dockHead' },
            h('span', { className: 'rs-dockTitle' }, t('files.title')),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-btn rs-btnSmall',
                disabled: fileBusy !== null || fileState.status === 'loading',
                title: t('files.refresh'),
                onClick: refreshFiles,
              },
              t('files.refresh'),
            ),
          ),
          renderCrumbs(),
          h(
            'div',
            { className: 'rs-fileTools' },
            h(
              'button',
              {
                type: 'button',
                className: 'rs-fileTool',
                disabled: !ready || fileBusy !== null,
                title: t('files.mkdir'),
                onClick: () => startFilePrompt('mkdir'),
              },
              `+ ${t('files.mkdir')}`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-fileTool',
                disabled: !ready || fileBusy !== null,
                title: t('files.upload'),
                onClick: triggerUpload,
              },
              t('files.upload'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-fileTool',
                disabled: !canDownload,
                title: fileSelected !== null && fileSelected.type !== 'file' ? t('files.fileOnly') : t('files.download'),
                onClick: () => void downloadSelected(),
              },
              t('files.download'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-fileTool',
                disabled: !canEntry,
                title: t('files.rename'),
                onClick: () => startFilePrompt('rename'),
              },
              t('files.rename'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-fileTool rs-fileToolDanger',
                disabled: !canEntry,
                title: t('files.delete'),
                onClick: () => startFilePrompt('delete'),
              },
              t('files.delete'),
            ),
          ),
          h('input', {
            ref: uploadInputRef,
            type: 'file',
            className: 'rs-hiddenInput',
            onChange: onUploadPicked,
          }),
          fileProgress !== null
            ? h(
                'div',
                { className: 'rs-fileProgress' },
                fileProgress.percent === null
                  ? t('files.downloading', { name: fileProgress.name })
                  : t('files.uploading', { name: fileProgress.name, percent: fileProgress.percent }),
              )
            : null,
          fileError !== null
            ? h(
                'div',
                { className: 'rs-fileNotice', role: 'alert' },
                h('span', { className: 'rs-fileNoticeText' }, fileError),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'rs-iconBtn',
                    'aria-label': t('dismiss'),
                    title: t('dismiss'),
                    onClick: () => setFileError(null),
                  },
                  '×',
                ),
              )
            : null,
          renderFilePrompt(),
          renderFileBody(),
        )
      }

      function renderStatusBar() {
        const fingerprint =
          activeServer !== null && typeof activeServer.hostKey === 'string' && activeServer.hostKey !== ''
            ? activeServer.hostKey
            : ''
        return h(
          'footer',
          { className: 'rs-statusBar' },
          h(
            'span',
            { className: 'rs-statusItem' },
            h(
              'span',
              {
                className:
                  ssh === null
                    ? 'rs-statusDot'
                    : sshAvailable
                      ? 'rs-statusDot rs-statusDotOn'
                      : 'rs-statusDot rs-statusDotError',
              },
            ),
            ssh === null ? t('loading') : sshAvailable ? t('status.sshAvailable') : t('status.sshUnavailable'),
          ),
          h(
            'span',
            { className: 'rs-statusItem rs-statusMono', title: t('status.target') },
            activeServer === null ? t('status.noSession') : targetOf(activeServer),
          ),
          h(
            'span',
            { className: 'rs-statusItem', title: fingerprint === '' ? t('status.noFingerprint') : fingerprint },
            h('span', { className: 'rs-statusKey' }, t('status.fingerprint')),
            h(
              'span',
              { className: 'rs-statusMono' },
              fingerprint === '' ? t('status.noFingerprint') : shortFingerprint(fingerprint),
            ),
          ),
          lastTest !== null && activeTabId !== null && lastTest.id === activeTabId
            ? h('span', { className: 'rs-statusItem' }, t('status.latency', { ms: lastTest.latencyMs }))
            : null,
          h('span', { className: 'rs-statusSpacer' }),
          h('span', { className: 'rs-statusItem', title: t('status.locale') }, localeLabel),
          h('span', { className: 'rs-statusItem', title: t('status.encoding') }, t('status.encoding')),
        )
      }

      function renderAddDialog() {
        if (!addOpen) return null
        const keyAuth = draft.auth === 'key'
        const contents = [
          field({
            key: 'label',
            label: t('servers.label'),
            input: h('input', {
              className: 'rs-input',
              value: draft.label,
              placeholder: t('servers.labelPlaceholder'),
              onChange: (event) => updateDraft({ label: event.target.value }),
            }),
          }),
          field({
            key: 'host',
            label: t('servers.host'),
            error: fieldErrors.host,
            input: h('input', {
              className: 'rs-input',
              value: draft.host,
              placeholder: t('servers.hostPlaceholder'),
              autoFocus: true,
              onChange: (event) => updateDraft({ host: event.target.value }),
            }),
          }),
          h(
            'div',
            { key: 'row-port-user', className: 'rs-formRow' },
            field({
              key: 'port',
              label: t('servers.port'),
              error: fieldErrors.port,
              input: h('input', {
                className: 'rs-input',
                value: draft.port,
                inputMode: 'numeric',
                placeholder: t('servers.portPlaceholder'),
                onChange: (event) => updateDraft({ port: event.target.value }),
              }),
            }),
            field({
              key: 'username',
              label: t('servers.username'),
              error: fieldErrors.username,
              input: h('input', {
                className: 'rs-input',
                value: draft.username,
                placeholder: t('servers.usernamePlaceholder'),
                onChange: (event) => updateDraft({ username: event.target.value }),
              }),
            }),
          ),
          field({
            key: 'auth',
            label: t('servers.auth'),
            input: h(
              'select',
              {
                className: 'rs-input',
                value: draft.auth,
                onChange: (event) => updateDraft({ auth: event.target.value === 'key' ? 'key' : 'password' }),
              },
              h('option', { key: 'password', value: 'password' }, t('servers.authPassword')),
              h('option', { key: 'key', value: 'key' }, t('servers.authKey')),
            ),
          }),
        ]
        if (keyAuth) {
          contents.push(
            h(
              'div',
              { key: 'key-fields', className: 'rs-formGroup' },
              field({
                key: 'keyPath',
                label: t('servers.keyPath'),
                error: fieldErrors.key,
                input: h('input', {
                  className: 'rs-input',
                  value: draft.keyPath,
                  placeholder: t('servers.keyPathPlaceholder'),
                  onChange: (event) => updateDraft({ keyPath: event.target.value }),
                }),
              }),
              h('div', { key: 'key-hint', className: 'rs-fieldHint' }, t('servers.keyHint')),
              field({
                key: 'privateKey',
                label: t('servers.privateKey'),
                input: h('textarea', {
                  className: 'rs-input rs-textarea',
                  rows: 3,
                  spellCheck: false,
                  value: draft.privateKey,
                  placeholder: t('servers.privateKeyPlaceholder'),
                  onChange: (event) => updateDraft({ privateKey: event.target.value }),
                }),
              }),
              field({
                key: 'passphrase',
                label: t('servers.passphrase'),
                input: h('input', {
                  type: 'password',
                  autoComplete: 'off',
                  className: 'rs-input',
                  value: draft.passphrase,
                  placeholder: t('servers.passphrasePlaceholder'),
                  onChange: (event) => updateDraft({ passphrase: event.target.value }),
                }),
              }),
            ),
          )
        } else {
          contents.push(
            field({
              key: 'password',
              label: t('servers.password'),
              error: fieldErrors.password,
              input: h('input', {
                type: 'password',
                autoComplete: 'off',
                className: 'rs-input',
                value: draft.password,
                placeholder: t('servers.passwordPlaceholder'),
                onChange: (event) => updateDraft({ password: event.target.value }),
              }),
            }),
          )
        }
        contents.push(
          addError === null
            ? null
            : h('div', { key: 'add-error', className: 'rs-formError', role: 'alert' }, addError),
          h(
            'div',
            { key: 'add-actions', className: 'rs-formActions' },
            h(
              'button',
              { type: 'button', className: 'rs-btn', disabled: addBusy, onClick: closeAddModal },
              t('cancel'),
            ),
            h(
              'button',
              { type: 'submit', className: 'rs-btn rs-btnPrimary', disabled: addBusy },
              addBusy ? t('add.adding') : t('add.submit'),
            ),
          ),
        )
        return h(
          'div',
          {
            className: 'rs-overlay',
            onClick: (event) => {
              if (event.target === event.currentTarget && !addBusy) closeAddModal()
            },
          },
          h(
            'div',
            { className: 'rs-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('add.title') },
            h(
              'div',
              { className: 'rs-dialogHead' },
              h('span', null, t('add.title')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'rs-iconBtn',
                  'aria-label': t('cancel'),
                  title: t('cancel'),
                  disabled: addBusy,
                  onClick: closeAddModal,
                },
                '×',
              ),
            ),
            h('form', { className: 'rs-form rs-dialogBody', onSubmit: submitAdd }, contents),
          ),
        )
      }

      return h(
        'div',
        { className: 'rs-page' },
        renderTabsBar(),
        renderBanners(),
        h('div', { className: 'rs-content' }, renderRail(), h('div', { className: 'rs-center' }, renderTerminal()), renderDock()),
        renderStatusBar(),
        renderAddDialog(),
      )
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'remote-servers: dictionaries')

        const t = ctx.locale.bind(NS)

        ctx.effect(() => {
          const tag = document.createElement('style')
          tag.dataset.plugin = 'dsh-remote-servers'
          tag.dataset.pluginCss = 'remote-servers/workbench.css'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'remote-servers: styles')

        const call = async (endpoint, payload) => {
          let response
          try {
            response = await fetch(ROUTE_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ endpoint, payload: payload ?? {} }),
            })
          } catch (failure) {
            throw new Error(t('error.unreachable', { message: messageOf(failure) }))
          }
          let envelope
          try {
            envelope = await response.json()
          } catch {
            throw new Error(t('error.badResponse', { status: response.status }))
          }
          if (envelope === null || typeof envelope !== 'object' || envelope.ok !== true) {
            const message =
              envelope !== null && typeof envelope === 'object' && envelope.error !== undefined
                ? String(envelope.error.message ?? '')
                : ''
            throw new Error(message === '' ? t('error.badResponse', { status: response.status }) : message)
          }
          return envelope.value
        }

        let pageMounted = false

        const Page = () => {
          useEffect(() => {
            pageMounted = true
            return () => {
              pageMounted = false
            }
          }, [])
          return h(WorkbenchPage, { ctx, t, call })
        }

        ctx.effect(() => {
          const disposePanel = ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Page),
          )
          const disposeEntry = ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 30,
                label: () => t('panel.title'),
                locale: NS,
              },
              PanelIcon,
            ),
          )
          return () => {
            if (pageMounted) {
              try {
                ctx.layout.selectPanel(null)
              } catch {
                /* the shell may already be tearing the layout down */
              }
            }
            if (typeof disposePanel === 'function') disposePanel()
            if (typeof disposeEntry === 'function') disposeEntry()
          }
        }, 'remote-servers: page and sidebar entry')

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.left', () =>
              ctx.slots.register(
                {
                  name: 'conversation.input.left',
                  id: 'remote-servers-picker',
                  order: 30,
                  locale: NS,
                },
                (props) => h(ServerPicker, { t, call, sessionId: props.sessionId }),
              ),
            ),
          'remote-servers: composer server picker',
        )
      },
    }
  },
})
