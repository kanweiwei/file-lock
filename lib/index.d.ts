// Type definitions for @camol/file-lock 2.0.1

declare class FileLock {
  constructor(filePath: string, options?: FileLock.AcquireOptions)

  readonly filePath: string

  isLocked(): boolean

  /** 文件大小（字节） */
  size(): number

  /** 走锁句柄读 */
  readAt(offset: number, length: number): Buffer

  /** 走锁句柄写，返回写入的字节数 */
  writeAt(offset: number, data: Uint8Array): number

  truncate(size: number): void

  /** FlushFileBuffers / fsync */
  flush(): void

  /** 更新 mtime */
  touch(): void

  /** 关闭句柄，幂等 */
  release(): void

  /** 走锁句柄读整个文件 */
  readAll(): Promise<Buffer>

  /**
   * 通过锁句柄覆盖写整个文件：truncate(0) -> 分块写 -> flush
   *
   * 默认写完不关闭句柄；传 { reopen: true } 时会在 flush 之后 close -> reopen，
   * 产生 USN 的 CLOSE 事件（同步客户端靠它触发同步），reopen 被别的进程占用时
   * 会在原生层重试（默认 5 次 × 50ms）
   */
  writeAll(data: Uint8Array | ArrayBuffer, options?: FileLock.WriteOptions): Promise<FileLock.WriteResult>

  /** 同上，内容来自另一个文件（流式） */
  writeFromFile(srcPath: string, options?: FileLock.WriteOptions): Promise<FileLock.WriteResult>

  /** @deprecated 用 acquire() */
  lock(): boolean
  /** @deprecated 用 release() */
  unlock(): boolean
  /** @deprecated 用 filePath */
  getFilePath(): string
  /** @deprecated 换路径请用 release() + acquire() */
  setFilePath(filePath: string): boolean
}

declare namespace FileLock {
  type LockFailureReason = 'busy' | 'denied' | 'missing' | 'unsupported' | 'io'

  interface AcquireOptions {
    /** 允许其他进程只读打开，默认 true */
    allowRead?: boolean
  }

  interface AcquireResult {
    ok: boolean
    lock?: FileLock
    reason?: LockFailureReason
    code?: number
  }

  interface WriteOptions {
    /** flush 之后 close -> reopen 一次，产生 USN 的 CLOSE 事件。默认 false（保持句柄不关） */
    reopen?: boolean
  }

  interface WriteResult {
    ok: boolean
    reason?: LockFailureReason
    code?: number
    /**
     * 仅当 ok 为 false 时可能出现：内容已经写进磁盘，只是最后那次 reopen 没成功
     * （句柄已释放，isLocked() 为 false），此时锁已经丢了，需要重新 acquire()
     */
    written?: boolean
  }

  /** 独占打开一个文件（Windows: share=READ；POSIX: open + flock(LOCK_EX|LOCK_NB)） */
  function acquire(filePath: string, options?: AcquireOptions): Promise<AcquireResult>

  /** 原生模块是否可用（不可用时 acquire 返回 reason:'unsupported'） */
  function isSupported(): boolean

  function reasonFromCode(code: number): LockFailureReason
}

export = FileLock
