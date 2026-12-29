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
 *
 * 查找交给 node-gyp-build：先 build/Release（本地 node-gyp 编译的产物），
 * 再 prebuilds/<platform>-<arch>/（npm 包里带的预编译二进制）。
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
   * 通过锁句柄覆盖写整个文件：truncate(0) -> 分块写 -> flush
   *
   * 默认写完不关闭句柄：句柄一直独占着，少一次 close/reopen 的竞态窗口。
   * 传 { reopen: true } 才会在 flush 之后 close -> reopen，用来产生 USN 的
   * CLOSE 事件（同步客户端是否需要它还在确认中）；reopen 被别的进程占住时
   * 原生层会重试「被占用」（见 _reopen）。
   *
   * @param {Uint8Array|Buffer|ArrayBuffer} data
   * @param {{ reopen?: boolean }} [options]
   * @returns {Promise<{ok: boolean, reason?: string, code?: number, written?: boolean}>}
   */
  async writeAll(data, options) {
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
      if (options && options.reopen) {
        return this._reopen()
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: 'io', code: error && error.code }
    }
  }

  /**
   * 同上，但内容来自另一个文件（流式读，不把整个文件读进内存）。
   *
   * @param {string} srcPath
   * @param {{ reopen?: boolean }} [options]
   * @returns {Promise<{ok: boolean, reason?: string, code?: number, written?: boolean}>}
   */
  async writeFromFile(srcPath, options) {
    try {
      if (!this.isLocked()) {
        return { ok: false, reason: 'io' }
      }
      // Guard against src === target: truncate(0) would wipe the source before
      // it is read, silently producing a 0-byte file that reports ok.
      if (path.resolve(srcPath) === path.resolve(this._path)) {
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
      if (options && options.reopen) {
        return this._reopen()
      }
      return { ok: true }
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

  /**
   * 写完以后 close -> reopen，产生 CLOSE 事件。
   *
   * close 到 reopen 之间可能刚好有别的进程拿到句柄（同步客户端的独占探测、
   * 另一个编辑器），所以原生层的 reopen 对「被占用」会重试几次
   * （默认 5 次 × 50ms），不用调用方兜。
   *
   * 重试都失败时返回 { ok: false, written: true, ... }：句柄已经没了
   * （isLocked() 为 false），但内容已经在磁盘上。
   */
  _reopen() {
    const res = this._native.reopen(this._allowRead)
    if (!res.ok) {
      return { ok: false, reason: reasonFromCode(res.code), code: res.code, written: true }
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
