// Focused unit tests for path identity: win32 spelling kept in `path`,
// case-folded comparison `key`, UNC recognition, and malformed input guards.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canonicalPath,
  createPathResolver,
  displayPath,
  isSameOrDescendant,
  makeCwd,
} from '../lib/path-identity.js'

test('win32 paths keep normalized casing in path and fold only the key', () => {
  const cwd = makeCwd('C:/Work/MixedCase/Repo')
  assert.deepEqual(cwd, {
    style: 'win32',
    path: "C:\\Work\\MixedCase\\Repo",
    key: "win32:c:\\work\\mixedcase\\repo",
  })
  assert.equal(displayPath(cwd.key), "c:\\work\\mixedcase\\repo")

  const nested = canonicalPath('Src/App.JS', cwd)
  assert.deepEqual(nested, {
    style: 'win32',
    path: "C:\\Work\\MixedCase\\Repo\\Src\\App.JS",
    key: "win32:c:\\work\\mixedcase\\repo\\src\\app.js",
  })

  const absolute = canonicalPath('C:/Work/MixedCase/Repo/Src/App.JS', cwd)
  assert.equal(absolute.path, "C:\\Work\\MixedCase\\Repo\\Src\\App.JS")
  assert.equal(absolute.key, nested.key)
  assert.equal(isSameOrDescendant(absolute.key, cwd.key), true)

  // A different spelling of the same directory shares one folded key.
  const otherCasing = makeCwd('c:/work/mixedcase/repo')
  assert.equal(otherCasing.path, "c:\\work\\mixedcase\\repo")
  assert.equal(otherCasing.key, cwd.key)
})

test('win32 resolver returns realpath casing in path while the key stays folded', () => {
  const seen = []
  const resolver = createPathResolver({
    platform: 'win32',
    realpath(path) {
      seen.push(path)
      if (path === "C:\\Work\\Original\\Src\\File.TS") return "C:\\Work\\RealCase\\Src\\File.TS"
      throw new Error('unexpected realpath: ' + path)
    },
    lstat() { throw new Error('unexpected lstat') },
    stat() { throw new Error('unexpected stat') },
  })
  const resolved = resolver.resolve('Src\\File.TS', makeCwd('C:/Work/Original'))
  assert.deepEqual(seen, ["C:\\Work\\Original\\Src\\File.TS"])
  assert.deepEqual(resolved, {
    style: 'win32',
    path: "C:\\Work\\RealCase\\Src\\File.TS",
    key: 'win32:c:\\work\\realcase\\src\\file.ts',
  })
})

test('win32 missing targets are appended to the real ancestor with realpath casing', () => {
  const calls = []
  const missing = path => Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' })
  const resolver = createPathResolver({
    platform: 'win32',
    realpath(path) {
      calls.push('realpath ' + path)
      if (path === "C:\\Work\\Original") return "C:\\Work\\RealCase"
      throw missing(path)
    },
    lstat(path) {
      throw missing(path)
    },
    stat(path) {
      calls.push('stat ' + path)
      assert.equal(path, "C:\\Work\\Original")
      return { isDirectory: () => true }
    },
  })
  const resolved = resolver.resolve('Docs\\NewFile.TXT', makeCwd('C:/Work/Original'))
  assert.deepEqual(resolved, {
    style: 'win32',
    path: "C:\\Work\\RealCase\\Docs\\NewFile.TXT",
    key: 'win32:c:\\work\\realcase\\docs\\newfile.txt',
  })
  assert.deepEqual(calls, [
    'realpath ' + "C:\\Work\\Original\\Docs\\NewFile.TXT",
    'realpath ' + "C:\\Work\\Original\\Docs",
    'realpath ' + "C:\\Work\\Original",
    'stat ' + "C:\\Work\\Original",
  ])
})

test('backslash UNC roots keep case in path and fold the key', () => {
  const unc = makeCwd("\\\\FileServer\\TeamShare\\MixedCase")
  assert.deepEqual(unc, {
    style: 'win32',
    path: "\\\\FileServer\\TeamShare\\MixedCase",
    key: "win32:\\\\fileserver\\teamshare\\mixedcase",
  })
  assert.equal(displayPath(unc.key), "\\\\fileserver\\teamshare\\mixedcase")

  const nested = canonicalPath('Docs\\Report.MD', unc)
  assert.equal(nested.path, "\\\\FileServer\\TeamShare\\MixedCase\\Docs\\Report.MD")
  assert.equal(nested.key, "win32:\\\\fileserver\\teamshare\\mixedcase\\docs\\report.md")
  assert.equal(isSameOrDescendant(nested.key, unc.key), true)

  // The backslash UNC spelling is lexically win32 on every host.
  assert.deepEqual(makeCwd("\\\\FileServer\\TeamShare", 'linux'), {
    style: 'win32',
    path: "\\\\FileServer\\TeamShare\\",
    key: "win32:\\\\fileserver\\teamshare\\",
  })
})

test('forward-slash UNC is win32 only in a Windows context and POSIX keeps // POSIX', () => {
  const windowsUnc = makeCwd('//FileServer/TeamShare/MixedCase', 'win32')
  assert.deepEqual(windowsUnc, {
    style: 'win32',
    path: "\\\\FileServer\\TeamShare\\MixedCase",
    key: "win32:\\\\fileserver\\teamshare\\mixedcase",
  })
  assert.deepEqual(canonicalPath('//FileServer/TeamShare/MixedCase', undefined, 'win32'), windowsUnc)
  assert.equal(makeCwd('//FileServer/TeamShare', 'win32').key, "win32:\\\\fileserver\\teamshare\\")

  const posixShape = makeCwd('//FileServer/TeamShare/MixedCase', 'linux')
  assert.deepEqual(posixShape, {
    style: 'posix',
    path: '/FileServer/TeamShare/MixedCase',
    key: 'posix:/FileServer/TeamShare/MixedCase',
  })
  const posixCwd = makeCwd('/work/repo', 'linux')
  assert.deepEqual(canonicalPath('//FileServer/TeamShare/MixedCase', posixCwd, 'linux'), posixShape)
  assert.equal(canonicalPath('//FileServer/TeamShare/MixedCase', undefined, 'linux'), undefined)

  // A win32 cwd already selects Windows semantics for forward-slash input.
  assert.equal(canonicalPath('//FileServer/TeamShare/MixedCase', makeCwd('C:/Work', 'linux'), 'linux').key, windowsUnc.key)

  // The resolver's platform-bound view agrees with the free functions.
  const winResolver = createPathResolver({
    platform: 'win32',
    realpath(path) {
      assert.equal(path, "\\\\FileServer\\TeamShare\\MixedCase")
      return path
    },
    lstat() { throw new Error('unexpected lstat') },
    stat() { throw new Error('unexpected stat') },
  })
  assert.equal(winResolver.canonicalPath('//FileServer/TeamShare/MixedCase', undefined).style, 'win32')
  const resolved = winResolver.resolve('//FileServer/TeamShare/MixedCase', undefined)
  assert.equal(resolved.path, "\\\\FileServer\\TeamShare\\MixedCase")
  assert.equal(resolved.key, windowsUnc.key)

  const linuxResolver = createPathResolver({ platform: 'linux' })
  assert.equal(linuxResolver.canonicalPath('//FileServer/TeamShare/MixedCase', undefined), undefined)
  assert.equal(linuxResolver.canonicalPath('//FileServer/TeamShare/MixedCase', posixCwd).key, posixShape.key)
})

test('default platform decides forward-slash UNC classification from the host', () => {
  const resolved = makeCwd('//FileServer/TeamShare/MixedCase')
  if (process.platform === 'win32') {
    assert.equal(resolved.style, 'win32')
    assert.equal(resolved.path, "\\\\FileServer\\TeamShare\\MixedCase")
  } else {
    assert.equal(resolved.style, 'posix')
    assert.equal(resolved.path, '/FileServer/TeamShare/MixedCase')
  }
})

test('malformed drive and UNC spellings stay rejected without broader guards', () => {
  const winCwd = makeCwd('C:/Work/Repo')
  const posixCwd = makeCwd('/work/repo', 'linux')

  for (const text of ["C:","C:relative","c:..\\escape"]) {
    for (const platform of ['win32', 'linux']) {
      assert.equal(makeCwd(text, platform), undefined, 'makeCwd ' + platform + ' ' + text)
      assert.equal(canonicalPath(text, winCwd, platform), undefined, 'canonicalPath win ' + platform + ' ' + text)
      assert.equal(canonicalPath(text, posixCwd, platform), undefined, 'canonicalPath posix ' + platform + ' ' + text)
    }
  }

  for (const text of ["\\\\","\\\\server","\\\\server\\","\\\\\\server\\share"]) {
    assert.equal(makeCwd(text), undefined, text)
    assert.equal(makeCwd(text, 'linux'), undefined, text)
    assert.equal(canonicalPath(text, winCwd), undefined, text)
    assert.equal(canonicalPath(text, posixCwd, 'linux'), undefined, text)
  }

  for (const text of ["//","//server","//server/","///server/share"]) {
    assert.equal(makeCwd(text, 'win32'), undefined, text)
    assert.equal(canonicalPath(text, winCwd), undefined, text)
    assert.equal(canonicalPath(text, undefined, 'win32'), undefined, text)
  }

  // POSIX keeps treating leading slashes as POSIX absolute paths.
  assert.equal(makeCwd('//server', 'linux').path, '/server')
  assert.equal(makeCwd('///server/share', 'linux').path, '/server/share')
  assert.equal(canonicalPath('//server', posixCwd, 'linux').key, 'posix:/server')

  // Existing guards against cwd-less and root-relative spellings are unchanged.
  assert.equal(makeCwd('\\relative'), undefined)
  assert.equal(canonicalPath('\\relative', undefined), undefined)
  assert.equal(canonicalPath('\\relative', posixCwd), undefined)
  assert.equal(canonicalPath('/absolute', undefined, 'win32'), undefined)
  assert.equal(canonicalPath('\\relative', winCwd).path, 'C:\\relative')
  assert.equal(canonicalPath('/absolute', winCwd).path, 'C:\\absolute')
})
