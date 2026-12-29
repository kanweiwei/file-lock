'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { acquire, isSupported } = require('../lib/index')

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-'))
  const file = path.join(dir, name)
  fs.writeFileSync(file, content)
  return file
}

test('native binding is available', () => {
  assert.strictEqual(isSupported(), true, 'native binding should load')
})

test('acquire / release', async () => {
  const file = tmpFile('a.txt', 'hello')

  const res = await acquire(file)
  assert.strictEqual(res.ok, true)
  assert.strictEqual(res.lock.isLocked(), true)
  assert.strictEqual(res.lock.filePath, file)

  res.lock.release()
  assert.strictEqual(res.lock.isLocked(), false)

  // release 之后再锁一次应该还能成功
  const again = await acquire(file)
  assert.strictEqual(again.ok, true)
  again.lock.release()
})

test('second acquire is rejected with reason busy', async () => {
  const file = tmpFile('b.txt', 'hello')

  const first = await acquire(file)
  assert.strictEqual(first.ok, true)

  const second = await acquire(file)
  assert.strictEqual(second.ok, false)
  assert.strictEqual(second.reason, 'busy')
  assert.strictEqual(typeof second.code, 'number')

  first.lock.release()

  const third = await acquire(file)
  assert.strictEqual(third.ok, true)
  third.lock.release()
})

test('missing file -> reason missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-'))
  const res = await acquire(path.join(dir, 'nope.txt'))
  assert.strictEqual(res.ok, false)
  assert.strictEqual(res.reason, 'missing')
})

test('writeAll writes content and keeps the lock', async () => {
  const file = tmpFile('c.txt', 'hello')

  const res = await acquire(file)
  const content = Buffer.from('你好, file-lock')
  const w = await res.lock.writeAll(content)

  assert.strictEqual(w.ok, true)
  assert.strictEqual(res.lock.isLocked(), true, 'writeAll 之后应该重新持有锁')
  assert.strictEqual(fs.readFileSync(file, 'utf8'), content.toString())
  assert.strictEqual(res.lock.size(), content.length)

  res.lock.release()
})

test('writeAll with reopen option closes and reopens the handle', async () => {
  const file = tmpFile('reopen-opt.txt', 'hello')

  const res = await acquire(file)
  const w = await res.lock.writeAll(Buffer.from('changed'), { reopen: true })
  assert.strictEqual(w.ok, true)
  assert.strictEqual(res.lock.isLocked(), true)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'changed')
  res.lock.release()
})

test('writeAll with shorter content truncates', async () => {
  const file = tmpFile('d.txt', 'a very long original content')

  const res = await acquire(file)
  const w = await res.lock.writeAll(Buffer.from('short'))
  assert.strictEqual(w.ok, true)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'short')
  res.lock.release()
})

test('writeAll with empty content truncates to zero', async () => {
  const file = tmpFile('e.txt', 'something')

  const res = await acquire(file)
  const w = await res.lock.writeAll(Buffer.alloc(0))
  assert.strictEqual(w.ok, true)
  assert.strictEqual(fs.statSync(file).size, 0)
  res.lock.release()
})

test('writeFromFile copies the source file', async () => {
  const src = tmpFile('src.txt', 'x'.repeat(3 * 1024 * 1024)) // 3MB，跨多个分块
  const file = tmpFile('f.txt', 'old')

  const res = await acquire(file)
  const w = await res.lock.writeFromFile(src)
  assert.strictEqual(w.ok, true)
  assert.strictEqual(fs.statSync(file).size, fs.statSync(src).size)
  assert.ok(fs.readFileSync(file).equals(fs.readFileSync(src)))
  res.lock.release()
})

test('readAll reads through the lock handle', async () => {
  const file = tmpFile('g.txt', 'read me')

  const res = await acquire(file)
  const buf = await res.lock.readAll()
  assert.strictEqual(buf.toString(), 'read me')
  res.lock.release()
})

test('touch updates mtime', async () => {
  const file = tmpFile('h.txt', 'x')
  const past = new Date(Date.now() - 3600 * 1000)
  fs.utimesSync(file, past, past)
  assert.ok(fs.statSync(file).mtimeMs < Date.now() - 1000)

  const res = await acquire(file)
  res.lock.touch()
  assert.ok(fs.statSync(file).mtimeMs >= Date.now() - 2000)
  res.lock.release()
})

test('writeAll fails after release', async () => {
  const file = tmpFile('i.txt', 'x')
  const res = await acquire(file)
  res.lock.release()

  const w = await res.lock.writeAll(Buffer.from('nope'))
  assert.strictEqual(w.ok, false)
})

test(
  'windows: the lock blocks write / rename / delete from other handles',
  { skip: process.platform !== 'win32' },
  async () => {
    const file = tmpFile('k.txt', 'hello')
    const res = await acquire(file)
    assert.strictEqual(res.ok, true)

    // 只读打开仍然允许（FILE_SHARE_READ）
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'hello')

    // 写 / 改名 / 删除都被拒绝
    assert.throws(() => fs.writeFileSync(file, 'nope'), /EBUSY|EPERM|EACCES/)
    assert.throws(() => fs.renameSync(file, file + '.renamed'), /EBUSY|EPERM|EACCES/)
    assert.throws(() => fs.unlinkSync(file), /EBUSY|EPERM|EACCES/)

    res.lock.release()

    // 释放后可以正常写
    fs.writeFileSync(file, 'ok')
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'ok')
  }
)

test('reopen retries and reports busy when the file is taken', async () => {
  const file = tmpFile('reopen-busy.txt', 'hello')

  const lock = (await acquire(file)).lock
  lock.release()

  // hold the file with another handle so that the reopen hits a sharing violation
  const other = await acquire(file)
  assert.strictEqual(other.ok, true)

  const res = lock._native.reopen(true, 2, 10)
  assert.strictEqual(res.ok, false)
  // one initial attempt plus two retries
  assert.strictEqual(res.attempts, 3)
  assert.strictEqual(typeof res.code, 'number')

  other.lock.release()
})

test('reopen succeeds on the first attempt when the file is free', async () => {
  const file = tmpFile('reopen-ok.txt', 'hello')

  const lock = (await acquire(file)).lock
  const res = lock._native.reopen(true)
  assert.strictEqual(res.ok, true)
  assert.strictEqual(res.attempts, 1)
  assert.strictEqual(lock.isLocked(), true)

  lock.release()
})

test('writeFromFile fails when src equals the locked file', async () => {
  const file = tmpFile('self.txt', 'do not lose me')

  const res = await acquire(file)
  const w = await res.lock.writeFromFile(file)
  assert.strictEqual(w.ok, false)
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'do not lose me')
  res.lock.release()
})

test('deprecated 1.x API still works', async () => {
  const FileLock = require('../lib/index')
  const file = tmpFile('j.txt', 'legacy')

  const lock = new FileLock(file)
  assert.strictEqual(lock.lock(), true)
  assert.strictEqual(lock.isLocked(), true)
  assert.strictEqual(lock.getFilePath(), file)
  assert.strictEqual(lock.unlock(), true)
  assert.strictEqual(lock.isLocked(), false)
})
