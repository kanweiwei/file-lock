'use strict'

const fs = require('fs')
const path = require('path')

// Chunk size for a single read/write call: keeps the main process from doing one
// huge syscall at once
const CHUNK_SIZE = 1024 * 1024

/**
 * Yields to the event loop once. writeAt is a synchronous native call, so writing a
 * large file in one go would block the main process; we yield between chunks.
 */
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Whether both paths point to the same file. Windows and macOS file systems are
 * case insensitive by default, so the comparison ignores case there - otherwise
 * the src === target guard could be bypassed by path casing.
 */
function isSamePath(a, b) {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return ra.toLowerCase() === rb.toLowerCase()
  }
  return ra === rb
}

let Binding = null
let bindingError = null
let bindingTried = false

/**
 * Loads the native module lazily.
 *
 * The .node file is deliberately not loaded on require: a failure to load it must
 * not take the whole main process down. When no binary is found this returns null
 * and the caller answers { ok: false, reason: 'unsupported' }.
 *
 * Lookup is left to node-gyp-build: first build/Release (output of a local
 * node-gyp build), then prebuilds/<platform>-<arch>/ (the binary shipped in the
 * npm package).
 */
function loadBinding() {
  if (bindingTried) {
    return Binding
  }
  bindingTried = true

  try {
    const load = require('node-gyp-build')
    Binding = load(path.join(__dirname, '..'))
    return Binding
  } catch (error) {
    bindingError = error
    return null
  }
}

function isSupported() {
  return loadBinding() !== null
}

/**
 * Maps a platform error code to a stable reason string.
 *
 * Windows: 32 ERROR_SHARING_VIOLATION / 33 ERROR_LOCK_VIOLATION / 5 ERROR_ACCESS_DENIED
 *          / 2 ERROR_FILE_NOT_FOUND / 3 ERROR_PATH_NOT_FOUND
 * POSIX:   11 (linux) & 35 (macOS) EWOULDBLOCK / 13 EACCES / 1 EPERM / 2 ENOENT / 20 ENOTDIR
 */
function reasonFromCode(code) {
  if (typeof code !== 'number') {
    return 'io'
  }
  if (process.platform === 'win32') {
    if (code === 32 || code === 33) return 'busy'
    if (code === 5) return 'denied'
    if (code === 2 || code === 3) return 'missing'
    return 'io'
  }
  if (code === 11 || code === 35) return 'busy'
  if (code === 13 || code === 1) return 'denied'
  if (code === 2 || code === 20) return 'missing'
  return 'io'
}

function toUint8Array(data) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  throw new TypeError('data must be a Buffer / Uint8Array / ArrayBuffer')
}

class FileLock {
  /**
   * @param {string} filePath
   * @param {{ allowRead?: boolean }} [options] allowRead defaults to true: other processes may still open the file read only
   */
  constructor(filePath, options) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('filePath must be a non-empty string')
    }
    this._path = filePath
    this._allowRead = !options || options.allowRead !== false

    const binding = loadBinding()
    this._native = binding ? new binding.FileLock(filePath) : null
  }

  get filePath() {
    return this._path
  }

  isLocked() {
    return !!(this._native && this._native.isLocked())
  }

  // ---------------------------------------------------------------- native layer (sync primitives)

  size() {
    this._assertLocked()
    return this._native.size()
  }

  readAt(offset, length) {
    this._assertLocked()
    return this._native.readAt(offset, length)
  }

  writeAt(offset, data) {
    this._assertLocked()
    return this._native.writeAt(offset, toUint8Array(data))
  }

  truncate(size) {
    this._assertLocked()
    this._native.truncate(size)
  }

  /** FlushFileBuffers / fsync */
  flush() {
    this._assertLocked()
    this._native.flush()
  }

  /** Updates mtime */
  touch() {
    this._assertLocked()
    this._native.touch()
  }

  /** Closes the handle, idempotent */
  release() {
    if (this._native) {
      this._native.release()
    }
  }

  // ---------------------------------------------------------------- JS layer (composed operations)

  async readAll() {
    this._assertLocked()
    const size = this._native.size()
    const out = Buffer.allocUnsafe(size)
    let pos = 0
    while (pos < size) {
      const chunk = this._native.readAt(pos, Math.min(CHUNK_SIZE, size - pos))
      if (chunk.length === 0) break
      chunk.copy(out, pos)
      pos += chunk.length
    }
    return out.subarray(0, pos)
  }

  /**
   * Overwrites the whole file through the lock handle: truncate(0) -> chunked
   * writes -> flush. The handle stays exclusive the whole time.
   *
   * @param {Uint8Array|Buffer|ArrayBuffer} data
   * @returns {Promise<{ok: boolean, reason?: string, code?: number}>}
   */
  async writeAll(data) {
    try {
      if (!this.isLocked()) {
        return { ok: false, reason: 'io' }
      }
      const buf = toUint8Array(data)
      this._native.truncate(0)
      for (let offset = 0; offset < buf.length; offset += CHUNK_SIZE) {
        if (offset > 0) await yieldToEventLoop()
        const chunk = buf.subarray(offset, Math.min(offset + CHUNK_SIZE, buf.length))
        let written = 0
        while (written < chunk.length) {
          written += this._native.writeAt(offset + written, chunk.subarray(written))
        }
      }
      this._native.flush()
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: 'io', code: error && error.code }
    }
  }

  /**
   * Same as writeAll, but the content comes from another file (streamed, the file
   * is never read into memory as a whole).
   *
   * @param {string} srcPath
   * @returns {Promise<{ok: boolean, reason?: string, code?: number}>}
   */
  async writeFromFile(srcPath) {
    try {
      if (!this.isLocked()) {
        return { ok: false, reason: 'io' }
      }
      // Guard against src === target: truncate(0) would wipe the source before
      // it is read, silently producing a 0-byte file that reports ok.
      if (isSamePath(srcPath, this._path)) {
        return { ok: false, reason: 'io', code: 'EINVAL' }
      }
      const handle = await fs.promises.open(srcPath, 'r')
      try {
        const stat = await handle.stat()
        const size = stat.size
        this._native.truncate(0)

        const buf = Buffer.allocUnsafe(CHUNK_SIZE)
        let pos = 0
        while (pos < size) {
          const { bytesRead } = await handle.read(buf, 0, Math.min(CHUNK_SIZE, size - pos), pos)
          if (bytesRead <= 0) break
          const slice = buf.subarray(0, bytesRead)
          let written = 0
          while (written < bytesRead) {
            written += this._native.writeAt(pos + written, slice.subarray(written))
          }
          pos += bytesRead
        }
      } finally {
        await handle.close()
      }
      this._native.flush()
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: 'io', code: error && error.code }
    }
  }

  // ---------------------------------------------------------------- internals

  _assertLocked() {
    if (!this._native) {
      throw new Error('@camol/file-lock: native binding is not available')
    }
    if (!this._native.isLocked()) {
      throw new Error('file is not locked')
    }
  }

  /** Opens and locks the file; returns { ok, reason?, code? } and never throws */
  _open() {
    if (!this._native) {
      return { ok: false, reason: 'unsupported' }
    }
    const res = this._native.open(this._allowRead)
    if (!res.ok) {
      return { ok: false, reason: reasonFromCode(res.code), code: res.code }
    }
    return { ok: true }
  }

  // ---------------------------------------------------------------- deprecated (1.x compatibility)

  /** @deprecated use acquire() */
  lock() {
    const res = this._open()
    if (!res.ok) {
      const error = new Error(
        `Failed to lock file: [${res.code === undefined ? '' : res.code}] ${res.reason}`
      )
      error.code = res.code
      throw error
    }
    return true
  }

  /** @deprecated use release() */
  unlock() {
    this.release()
    return true
  }

  /** @deprecated use filePath */
  getFilePath() {
    return this._path
  }

  /** @deprecated use release() + acquire() to change the path */
  setFilePath(filePath) {
    if (this.isLocked()) {
      throw new Error('File is locked')
    }
    this._path = filePath
    const binding = loadBinding()
    this._native = binding ? new binding.FileLock(filePath) : null
    return true
  }
}

/**
 * Opens a file exclusively.
 *
 * @param {string} filePath
 * @param {{ allowRead?: boolean }} [options]
 * @returns {Promise<{ok: boolean, lock?: FileLock, reason?: string, code?: number}>}
 */
async function acquire(filePath, options) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return { ok: false, reason: 'io' }
  }
  let lock
  try {
    lock = new FileLock(filePath, options)
  } catch (error) {
    return { ok: false, reason: 'io' }
  }
  const res = lock._open()
  if (!res.ok) {
    return res
  }
  return { ok: true, lock }
}

module.exports = FileLock
module.exports.FileLock = FileLock
module.exports.acquire = acquire
module.exports.isSupported = isSupported
module.exports.reasonFromCode = reasonFromCode
module.exports.default = FileLock
