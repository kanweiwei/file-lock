// Type definitions for @camol/file-lock 2.0.3

declare class FileLock {
  constructor(filePath: string, options?: FileLock.AcquireOptions)

  readonly filePath: string

  isLocked(): boolean

  /** File size in bytes */
  size(): number

  /** Reads through the lock handle */
  readAt(offset: number, length: number): Buffer

  /** Writes through the lock handle, returns the number of bytes written */
  writeAt(offset: number, data: Uint8Array): number

  truncate(size: number): void

  /** FlushFileBuffers / fsync */
  flush(): void

  /** Updates mtime */
  touch(): void

  /** Closes the handle, idempotent */
  release(): void

  /** Reads the whole file through the lock handle */
  readAll(): Promise<Buffer>

  /** Overwrites the whole file through the lock handle: truncate(0) -> chunked writes -> flush, the handle stays exclusive */
  writeAll(data: Uint8Array | ArrayBuffer): Promise<FileLock.WriteResult>

  /** Same as writeAll, but the content comes from another file (streamed) */
  writeFromFile(srcPath: string): Promise<FileLock.WriteResult>

  /** @deprecated use acquire() */
  lock(): boolean
  /** @deprecated use release() */
  unlock(): boolean
  /** @deprecated use filePath */
  getFilePath(): string
  /** @deprecated use release() + acquire() to change the path */
  setFilePath(filePath: string): boolean
}

declare namespace FileLock {
  type LockFailureReason = 'busy' | 'denied' | 'missing' | 'unsupported' | 'io'

  interface AcquireOptions {
    /** Other processes may still open the file read only, defaults to true */
    allowRead?: boolean
  }

  interface AcquireResult {
    ok: boolean
    lock?: FileLock
    reason?: LockFailureReason
    code?: number
  }

  interface WriteResult {
    ok: boolean
    reason?: LockFailureReason
    code?: number
  }

  /** Opens a file exclusively (Windows: share=READ; POSIX: open + flock(LOCK_EX|LOCK_NB)) */
  function acquire(filePath: string, options?: AcquireOptions): Promise<AcquireResult>

  /** Whether the native module is available (acquire answers reason:'unsupported' otherwise) */
  function isSupported(): boolean

  function reasonFromCode(code: number): LockFailureReason
}

export = FileLock
