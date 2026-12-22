'use strict'

const fs = require('fs')
const path = require('path')

// 一次写入/读取的块大小：避免在主进程里做超大的一次性系统调用
const CHUNK_SIZE = 1024 * 1024

let Binding = null
let bindingError = null
let bindingTried = false

/**
 * 懒加载原生模块。
 *
 * 注意：这里刻意不在 require 时加载 .node —— 加载失败不应该让整个主进程启动失败。
 * 找不到二进制时返回 null，调用方得到 { ok: false, reason: 'unsupported' }。
 */
function loadBinding() {
  if (bindingTried) {
    return Binding
  }
  bindingTried = true

  const platform = process.platform
  const arch = process.arch
  const bindingDir = path.join(__dirname, 'binding')

  // node-pre-gyp 用 package.json 里的 napi_versions（现在固定是 6）命名目录，
  // 这里把 6 和运行时实际 napi 版本都试一遍。
  const napiVersions = Array.from(new Set([6, Number(process.versions.napi)]))
  const libcs = platform === 'linux' ? ['glibc', 'musl'] : ['unknown']

  const candidates = []
  for (const version of napiVersions) {
    for (const libc of libcs) {
      candidates.push(path.join(bindingDir, `napi-v${version}-${platform}-${libc}-${arch}`, 'file_lock.node'))
    }
  }
  candidates.push(path.join(__dirname, '..', 'build', 'Release', 'file_lock.node'))
  for (const version of napiVersions) {
    candidates.push(path.join(__dirname, '..', `build-tmp-napi-v${version}`, 'Release', 'file_lock.node'))
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        Binding = require(candidate)
        return Binding
      }
    } catch (error) {
      bindingError = error
    }
  }

  if (!bindingError) {
    bindingError = new Error(
      `@camol/file-lock: no prebuilt binary for ${platform}-${arch} (napi ${process.versions.napi})`
    )
  }
  return null
}

function isSupported() {
  return loadBinding() !== null
}

/**
 * 把平台错误码映射成稳定的原因字符串。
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
   * @param {{ allowRead?: boolean }} [options] allowRead 默认 true：允许其他进程只读打开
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

  // ---------------------------------------------------------------- 原生层（同步原语）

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

  /** 更新 mtime */
  touch() {
    this._assertLocked()
    this._native.touch()
  }

  /** 关闭句柄，幂等 */
  release() {
    if (this._native) {
      this._native.release()
    }
  }

  // ---------------------------------------------------------------- JS 层（组合动作）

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
   * 通过锁句柄覆盖写整个文件：truncate(0) -> 分块写 -> flush -> close -> reopen
   *
   * close -> reopen 是为了产生 USN 的 CLOSE 事件（坚果云靠它触发同步）。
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
        const chunk = buf.subarray(offset, Math.min(offset + CHUNK_SIZE, buf.length))
        let written = 0
        while (written < chunk.length) {
          written += this._native.writeAt(offset + written, chunk.subarray(written))
        }
      }
      this._native.flush()
      return this._reopen()
    } catch (error) {
      return { ok: false, reason: 'io', code: error && error.code }
    }
  }

  /**
   * 同上，但内容来自另一个文件（流式读，不把整个文件读进内存）。
   *
   * @param {string} srcPath
   * @returns {Promise<{ok: boolean, reason?: string, code?: number}>}
   */
  async writeFromFile(srcPath) {
    try {
      if (!this.isLocked()) {
        return { ok: false, reason: 'io' }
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
      return this._reopen()
    } catch (error) {
      return { ok: false, reason: 'io', code: error && error.code }
    }
  }

  // ---------------------------------------------------------------- 内部

  _assertLocked() {
    if (!this._native) {
      throw new Error('@camol/file-lock: native binding is not available')
    }
    if (!this._native.isLocked()) {
      throw new Error('file is not locked')
    }
  }

  /** 打开并独占文件；返回 { ok, reason?, code? }，不抛异常 */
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

  /** 写完以后 close -> reopen，产生 CLOSE 事件 */
  _reopen() {
    this._native.release()
    const res = this._native.open(this._allowRead)
    if (!res.ok) {
      return { ok: false, reason: reasonFromCode(res.code), code: res.code }
    }
    return { ok: true }
  }

  // ---------------------------------------------------------------- 已废弃（1.x 兼容）

  /** @deprecated 用 acquire() */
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

  /** @deprecated 用 release() */
  unlock() {
    this.release()
    return true
  }

  /** @deprecated 用 filePath */
  getFilePath() {
    return this._path
  }

  /** @deprecated 换路径请用 release() + acquire() */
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
 * 独占打开一个文件。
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
