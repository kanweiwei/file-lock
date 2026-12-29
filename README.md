# file-lock

使用 node-addon-api 开发，用于独占打开文件，并通过这个独占句柄读写文件。

- **Windows**：`CreateFileW(GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ)`
  → 其他进程只能**只读**打开；写、删除、改名都会被拒绝
- **POSIX**：`open(O_RDWR | O_CLOEXEC)` + `flock(LOCK_EX | LOCK_NB)`

# Support

| os      | arch                       | prebuilt |
| ------- | -------------------------- | -------- |
| windows | x64 / ia32                 | ✅       |
| windows | arm64                      | 无，需本地编译 |
| mac     | x64 / arm64                | ✅       |
| linux   | x64 / arm64（glibc / musl） | ✅       |

标注“无，需本地编译”的平台不会下载到预编译二进制，安装时走 `node-gyp rebuild`，需要本机有 C++ 工具链。

原生模块**懒加载**：`require` 时不会加载 `.node`，首次 `acquire()` 才加载。
找不到二进制时 `acquire()` 返回 `{ ok: false, reason: 'unsupported' }`，不会让进程启动失败。

# Install Package

```bash
yarn add @camol/file-lock
```

预编译二进制用 `prebuildify` + `node-gyp-build` 管理：

- npm 包里自带各平台的预编译二进制：`prebuilds/<platform>-<arch>/@camol+file-lock.<libc>.node`
- `install` 钩子是 `node-gyp-build`：命中预编译直接用；没命中（或 `--build-from-source`）就 `node-gyp rebuild` 本地编译
- 本地编译需要 C++ 工具链：Windows 为 Visual Studio Build Tools，macOS 为 Xcode Command Line Tools，Linux 为 gcc/g++ + python3
- 运行时 `lib/index.js` 也通过 `node-gyp-build` 懒加载；找不到二进制时 `acquire()` 返回 `{ ok: false, reason: 'unsupported' }`，不会让进程起不来
- 也可以用 `npm run build` 手动编译，`npm run prebuild` 生成当前平台的预编译二进制

# Usage

```javascript
const { acquire } = require('@camol/file-lock')

const res = await acquire('/tmp/xxx.docx')
if (!res.ok) {
  // res.reason: 'busy' | 'denied' | 'missing' | 'unsupported' | 'io'
  // res.code:   平台错误码（GetLastError / errno）
  return
}

const lock = res.lock
lock.filePath // 路径
lock.isLocked() // true
lock.touch() // 更新 mtime

// 通过锁句柄写整个文件：truncate(0) -> 分块写 -> fsync -> close -> reopen
const r = await lock.writeAll(Buffer.from('hello'))
// 或者从别的文件流式写
// await lock.writeFromFile('/tmp/tmp.docx')

// 通过锁句柄读
const buf = await lock.readAll()

lock.release() // 关闭句柄，幂等
```

## 为什么写完要 close → reopen

坚果云客户端靠 NTFS USN 的 **CLOSE** 事件触发同步：
如果一直用同一个写句柄原地更新、既不 close 也不 rename，客户端要等到文件关闭才触发同步。
所以 `writeAll()` / `writeFromFile()` 在 `flush()` 之后会 `release()` 再 `open()`。

## API

| 方法 | 说明 |
| --- | --- |
| `acquire(filePath, { allowRead = true })` | 独占打开，返回 `{ ok, lock?, reason?, code? }`，**不抛异常** |
| `lock.isLocked()` | 是否还持有句柄 |
| `lock.size()` | 文件大小 |
| `lock.readAt(offset, length)` | 走锁句柄读 |
| `lock.writeAt(offset, data)` | 走锁句柄写，返回写入字节数 |
| `lock.truncate(size)` | 截断 / 扩展 |
| `lock.flush()` | `FlushFileBuffers` / `fsync` |
| `lock.touch()` | 更新 mtime |
| `lock.release()` | 关闭句柄，幂等 |
| `lock.readAll()` | 走锁句柄读整个文件 |
| `lock.writeAll(data)` | 覆盖写 + flush + close→reopen，返回 `{ ok, reason?, code? }` |
| `lock.writeFromFile(srcPath)` | 同上，内容来自另一个文件 |

### 1.x 兼容（已废弃）

`new FileLock(path)` + `lock()` / `unlock()` / `isLocked()` / `getFilePath()` / `setFilePath()`
仍然可用，但内部已经改成新实现，新代码请用 `acquire()`。
