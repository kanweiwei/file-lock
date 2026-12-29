'use strict'

/**
 * 安装脚本：优先用预编译二进制，没有（或下载失败）就本地编译。
 *
 * 顺序：
 *   1. lib/binding/<triple>/file_lock.node 如果已经在包里（npm 包自带）→ 直接用
 *   2. 从 GitHub Release 下载对应平台的 file_lock-<triple>.node → 成功就用
 *   3. 本地 `node-gyp rebuild` 编译（需要 C++ 工具链）
 *   4. 都失败 → 打印警告后正常退出：库本身会降级成 `unsupported`，不会让主进程起不来
 *
 * 环境变量：
 *   FILE_LOCK_FORCE_BUILD=1    跳过预编译，强制本地编译
 *   FILE_LOCK_SKIP_DOWNLOAD=1  跳过下载，只用本地已有的预编译或编译
 *   FILE_LOCK_BINARY_HOST=...  覆盖下载地址前缀
 */

const fs = require('fs')
const path = require('path')
const https = require('https')
const { execFileSync } = require('child_process')

const pkg = require('../package.json')

const ROOT = path.join(__dirname, '..')

function triple() {
  const platform = process.platform
  let libc = 'unknown'
  if (platform === 'linux') {
    libc = 'glibc'
    try {
      const report = process.report && process.report.getReport()
      if (report && report.header && !report.header.glibcVersionRuntime) {
        libc = 'musl'
      }
    } catch (e) {
      // keep glibc
    }
  }
  // Node-API 是 ABI 稳定的，目录名统一用 6 这一档（和 lib/index.js 的查找一致）
  return `napi-v6-${platform}-${libc}-${process.arch}`
}

function binaryHost() {
  return (process.env.FILE_LOCK_BINARY_HOST ||
    `https://github.com/kanweiwei/file-lock/releases/download/v${pkg.version}`).replace(/\/+$/, '')
}

function targetPath() {
  return path.join(ROOT, 'lib', 'binding', triple(), 'file_lock.node')
}

function builtPath() {
  return path.join(ROOT, 'build', 'Release', 'file_lock.node')
}

function hasPrebuilt() {
  try {
    const p = targetPath()
    return fs.statSync(p).size > 0
  } catch (e) {
    return false
  }
}

function httpGet(url, redirects) {
  redirects = redirects || 0
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'file-lock-install' } }, (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && res.headers.location && redirects < 5) {
        res.resume()
        resolve(httpGet(new URL(res.headers.location, url).toString(), redirects + 1))
        return
      }
      if (status !== 200) {
        res.resume()
        reject(new Error(`HTTP ${status} for ${url}`))
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    })
    req.setTimeout(10000, () => req.destroy(new Error('download timeout')))
    req.on('error', reject)
  })
}

function looksLikeBinary(buf) {
  if (!buf || buf.length < 1024) {
    return false
  }
  // PE (Windows) / ELF (Linux) / Mach-O (macOS, 32/64 位和 universal)
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true
  const magic = buf.readUInt32BE(0)
  return (
    magic === 0xcffaedfe ||
    magic === 0xcefaedfe ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca
  )
}

async function downloadPrebuilt() {
  const url = `${binaryHost()}/file_lock-${triple()}.node`
  const buf = await httpGet(url)
  if (!looksLikeBinary(buf)) {
    throw new Error(`downloaded file is not a valid binary: ${url}`)
  }
  const dest = targetPath()
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp`
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, dest)
  return url
}

function findNodeGyp() {
  const candidates = []
  if (process.env.npm_config_node_gyp) {
    candidates.push(process.env.npm_config_node_gyp)
  }
  try {
    candidates.push(require.resolve('node-gyp/bin/node-gyp.js'))
  } catch (e) {
    // node-gyp not installed in the tree
  }
  const nodeDir = path.dirname(process.execPath)
  candidates.push(
    path.join(nodeDir, 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js')
  )
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate
      }
    } catch (e) {
      // keep looking
    }
  }
  return null
}

function buildFromSource() {
  const nodeGyp = findNodeGyp()
  const args = ['rebuild']
  if (process.env.FILE_LOCK_BUILD_TOOLS_LOG === '1') {
    args.unshift('--loglevel=verbose')
  }
  let command = process.execPath
  let argv = [nodeGyp].concat(args)
  let shell = false
  if (!nodeGyp) {
    // 没找到 node-gyp 就走 npx；Windows 上要经过 shell，否则 spawn .cmd 会 EINVAL
    command = process.platform === 'win32' ? 'npx.cmd' : 'npx'
    argv = ['--yes', 'node-gyp'].concat(args)
    shell = process.platform === 'win32'
  }
  execFileSync(command, argv, { cwd: ROOT, stdio: 'inherit', shell })
  return fs.existsSync(builtPath())
}

async function main() {
  if (process.env.FILE_LOCK_FORCE_BUILD !== '1') {
    if (hasPrebuilt()) {
      console.log(`[@camol/file-lock] using prebuilt binary: ${targetPath()}`)
      return
    }
    if (process.env.FILE_LOCK_SKIP_DOWNLOAD !== '1') {
      try {
        const url = await downloadPrebuilt()
        console.log(`[@camol/file-lock] downloaded prebuilt binary: ${url}`)
        return
      } catch (error) {
        console.warn(`[@camol/file-lock] prebuilt download failed (${error.message}), falling back to source build`)
      }
    }
  }

  console.log('[@camol/file-lock] building from source with node-gyp ...')
  try {
    const ok = buildFromSource()
    if (ok) {
      console.log(`[@camol/file-lock] built: ${builtPath()}`)
      return
    }
    console.warn(
      `[@camol/file-lock] build finished but ${builtPath()} was not found; the lock will fall back to "unsupported"`
    )
  } catch (error) {
    console.warn(
      `[@camol/file-lock] source build failed: ${error && error.message}\n` +
        '  A C++ toolchain is required: Visual Studio Build Tools (Windows), ' +
        'Xcode Command Line Tools (macOS), gcc/g++ + python3 (Linux).\n' +
        '  The module will keep working in degraded mode (acquire() returns reason "unsupported").'
    )
  }
}

main().catch((error) => {
  console.warn(`[@camol/file-lock] install script failed: ${error && error.message}`)
})
