# file-lock

Built with node-addon-api. Opens a file exclusively and reads and writes it through
that same handle.

- **Windows**: `CreateFileW(GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ)`
  -> other processes can only open the file **read only**; write, delete and rename are rejected
- **POSIX**: `open(O_RDWR | O_CLOEXEC)` + `flock(LOCK_EX | LOCK_NB)`

# Support

| os      | arch                          | prebuilt                  |
| ------- | ----------------------------- | ------------------------- |
| windows | x64 / ia32                    | ✅                        |
| windows | arm64                         | no, build from source     |
| mac     | x64 / arm64                   | ✅                        |
| linux   | x64 / arm64 (glibc / musl)    | ✅                        |

Platforms marked "no, build from source" have no prebuilt binary to download, so the
install runs `node-gyp rebuild` and needs a C++ toolchain locally.

The native module is loaded **lazily**: `require` does not load the `.node` file, the
first `acquire()` does. When no binary is found, `acquire()` answers
`{ ok: false, reason: 'unsupported' }` instead of failing the process start.

# Install Package

```bash
yarn add @camol/file-lock
```

Prebuilt binaries are managed with `prebuildify` + `node-gyp-build`:

- the npm package ships the binary of every supported platform:
  `prebuilds/<platform>-<arch>/@camol+file-lock.<libc>.node`
- the `install` hook is `node-gyp-build`: it uses the prebuilt binary when it matches,
  otherwise (or with `--build-from-source`) it runs `node-gyp rebuild`
- a local build needs a C++ toolchain: Visual Studio Build Tools on Windows, Xcode
  Command Line Tools on macOS, gcc/g++ + python3 on Linux
- at runtime `lib/index.js` goes through `node-gyp-build` as well; when no binary is
  found `acquire()` answers `{ ok: false, reason: 'unsupported' }` and the process
  still starts
- `npm run build` builds manually, `npm run prebuild` generates the binary of the
  current platform

# Usage

```javascript
const { acquire } = require('@camol/file-lock')

const res = await acquire('/tmp/xxx.docx')
if (!res.ok) {
  // res.reason: 'busy' | 'denied' | 'missing' | 'unsupported' | 'io'
  // res.code:   platform error code (GetLastError / errno)
  return
}

const lock = res.lock
lock.filePath // path
lock.isLocked() // true
lock.touch() // updates mtime

// write the whole file through the lock handle: truncate(0) -> chunked writes -> fsync
// (the handle stays open the whole time)
const r = await lock.writeAll(Buffer.from('hello'))
// or stream it from another file
// await lock.writeFromFile('/tmp/tmp.docx')

// read through the lock handle
const buf = await lock.readAll()

lock.release() // closes the handle, idempotent
```

## API

| method | description |
| --- | --- |
| `acquire(filePath, { allowRead = true })` | opens the file exclusively, returns `{ ok, lock?, reason?, code? }`, **never throws** |
| `lock.isLocked()` | whether the handle is still held |
| `lock.size()` | file size |
| `lock.readAt(offset, length)` | reads through the lock handle |
| `lock.writeAt(offset, data)` | writes through the lock handle, returns bytes written |
| `lock.truncate(size)` | truncate / extend |
| `lock.flush()` | `FlushFileBuffers` / `fsync` |
| `lock.touch()` | updates mtime |
| `lock.release()` | closes the handle, idempotent |
| `lock.readAll()` | reads the whole file through the lock handle |
| `lock.writeAll(data)` | overwrites the file + flush, returns `{ ok, reason?, code? }` |
| `lock.writeFromFile(srcPath)` | same, with the content of another file |

### 1.x compatibility (deprecated)

`new FileLock(path)` + `lock()` / `unlock()` / `isLocked()` / `getFilePath()` /
`setFilePath()` still work, but they now run on the new implementation. New code should
use `acquire()`.
