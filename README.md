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

// 通过锁句柄写整个文件：truncate(0) -> 分块写 -> fsync（句柄保持不动）
const r = await lock.writeAll(Buffer.from('hello'))
// 需要产生 CLOSE 记录时：await lock.writeAll(buf, { reopen: true })
// 或者从别的文件流式写
// await lock.writeFromFile('/tmp/tmp.docx')

// 通过锁句柄读
const buf = await lock.readAll()

lock.release() // 关闭句柄，幂等
```

## 写完要不要 close → reopen

同步客户端（坚果云）靠 NTFS USN 事件触发同步，写法上一直有两种说法：
一种说必须让文件出现 **CLOSE** 事件，另一种说写完 `FlushFileBuffers` 就够了。
这一点还在跟客户端确认，所以：

* `writeAll()` / `writeFromFile()` **默认不关闭句柄**：`flush()` 之后保持独占，
  没有 close/reopen 的竞态窗口；
* 传 `{ reopen: true }` 时会在 `flush()` 之后 `release()` 再 `open()`，产生 CLOSE 事件。

reopen 时如果别的进程刚好拿着文件（同步客户端会用一次极短的独占打开来探测占用），
原生层的 `reopen` 会对这类「被占用」重试（默认 5 次 × 50ms）。重试都失败时返回
`{ ok: false, reason: 'busy', written: true }`——内容已经写在磁盘上，但句柄没了
（`isLocked()` 为 false），调用方需要重新 `acquire()`。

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
| `lock.writeAll(data, { reopen = false })` | 覆盖写 + flush，返回 `{ ok, reason?, code?, written? }`；`reopen: true` 时再 close→reopen（会重试被占用） |
| `lock.writeFromFile(srcPath, { reopen = false })` | 同上，内容来自另一个文件 |

### 1.x 兼容（已废弃）

`new FileLock(path)` + `lock()` / `unlock()` / `isLocked()` / `getFilePath()` / `setFilePath()`
仍然可用，但内部已经改成新实现，新代码请用 `acquire()`。
