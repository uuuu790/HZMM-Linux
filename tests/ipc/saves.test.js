import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// World save backups: finding the worlds wherever the game keeps them (it has
// kept them three ways), backing every file of a world up, and putting a
// backup back without leaving the world's save in two places. Real folders
// throughout; the save folder below is laid out like a real one that has
// worlds of all three ages.

const store = vi.hoisted(() => ({ dir: '' }))
vi.mock('../../src/main/services/config-store', () => ({
  default: { get: (k, d = null) => d, set: () => {}, getConfigDir: () => store.dir },
}))

const log = vi.hoisted(() => ({ lines: [] }))
vi.mock('../../src/main/services/logger', () => ({
  default: {
    info: (m) => log.lines.push(['info', String(m)]),
    warn: (m) => log.lines.push(['warn', String(m)]),
    error: (m) => log.lines.push(['error', String(m)]),
  },
}))

const handlers = vi.hoisted(() => new Map())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
}))

const { registerSavesIpc } = await import('../../src/main/ipc/saves')

const savedLocalAppData = process.env.LOCALAPPDATA
let root, saveDir, backupsDir

const onWindows = process.platform === 'win32'
const call = (channel, ...args) => handlers.get(channel)(null, ...args)
const outcome = (fn) => { try { return fn() } catch (err) { return err } }

const T = (iso) => new Date(iso)
/** Writes a file under the save folder; rel uses '/'. */
function put(rel, content = rel, time = T('2026-10-27T12:05:00Z')) {
  const file = path.join(saveDir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  fs.utimesSync(file, time, time)
  return file
}
const read = (rel, base = saveDir) => fs.readFileSync(path.join(base, rel), 'utf8')
const exists = (rel, base = saveDir) => fs.existsSync(path.join(base, rel))
/** Every file under dir, as sorted '/'-separated paths. */
function tree(dir) {
  const out = []
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(d, e.name), r)
      else out.push(r)
    }
  }
  if (fs.existsSync(dir)) walk(dir, '')
  return out.sort()
}
const backupNames = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).sort() : [])
const autoBackups = () => backupNames().filter(n => n.startsWith('save_backup_auto_'))
const manualBackups = () => backupNames().filter(n => n.startsWith('save_backup_') && !n.startsWith('save_backup_auto_'))
const metaOf = (name) => JSON.parse(fs.readFileSync(path.join(backupsDir, name, 'backup.json'), 'utf8'))

const COMPANIONS = ['CharPreview.sav', 'FoliageData.sav', 'Host_Offline.sav', 'MinimapPOE.sav', 'MinimapRender.exr', 'NodeAIData.sav']

// "old": everything flat, the way the game kept worlds at first.
function makeOld() {
  put('Save_old.sav', 'OLD main', T('2026-04-02T06:06:00Z'))
  put('old_CharPreview.sav', 'OLD preview', T('2026-04-02T06:06:00Z'))
  put('old_Foliage.sav', 'OLD foliage', T('2026-04-02T06:06:00Z'))
}
// "mid": the main save (and the game's previous save) still flat, the rest in
// the world's folder; a flat CharPreview from before is left behind.
function makeMid() {
  put('Save_mid.sav', 'MID main', T('2026-08-28T13:18:00Z'))
  put('Save_mid_BK_.sav', 'MID previous save', T('2026-08-28T13:17:00Z'))
  put('mid_CharPreview.sav', 'MID old flat preview', T('2026-03-30T07:31:00Z'))
  for (const f of COMPANIONS) put(`mid/${f}`, `MID ${f}`, T('2026-08-28T13:18:00Z'))
}
// "new": everything in the world's folder, with the game's own safety copies.
function makeNew() {
  put('new/Save_new.sav', 'NEW main', T('2026-10-27T12:05:00Z'))
  put('new/Save_new_BK_.sav', 'NEW previous save', T('2026-10-27T12:03:00Z'))
  for (const f of COMPANIONS) put(`new/${f}`, `NEW ${f}`, T('2026-10-27T12:05:00Z'))
  for (const n of ['0', '1', '10']) {
    put(`new/_Backup/${n}/Save_new.sav`, `NEW rotation ${n}`, T('2026-10-27T11:00:00Z'))
    put(`new/_Backup/${n}/Host_Offline.sav`, `NEW rotation ${n} host`, T('2026-10-27T11:00:00Z'))
  }
  put('new_CharPreview.sav', 'NEW old flat preview', T('2026-06-02T10:58:00Z'))
  put('new_Foliage.sav', 'NEW old flat foliage', T('2026-06-02T10:58:00Z'))
}
const NEW_FILES = ['new_CharPreview.sav', 'new_Foliage.sav', ...COMPANIONS.map(f => `new/${f}`), 'new/Save_new.sav'].sort()
const MID_FILES = ['Save_mid.sav', 'mid_CharPreview.sav', ...COMPANIONS.map(f => `mid/${f}`)].sort()
const OLD_FILES = ['Save_old.sav', 'old_CharPreview.sav', 'old_Foliage.sav']

// Things in a save folder that are not worlds.
function makeNotWorlds() {
  put('CC_Presets.sav')
  put('Save_ClanData.sav')
  put('Save_gone_BK_.sav', 'a previous save whose world is gone')
  put('empty/CharPreview.sav', 'a folder without a main save')
  put('notes/readme.txt')
  put('Minimap_01FC64FA.sav')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hzmm-saves-'))
  process.env.LOCALAPPDATA = path.join(root, 'Local')
  saveDir = path.join(root, 'Local', 'HumanitZ', 'Saved', 'SaveGames', 'SaveList', 'Default')
  fs.mkdirSync(saveDir, { recursive: true })
  store.dir = path.join(root, 'Roaming', 'hzmm-manager')
  fs.mkdirSync(store.dir, { recursive: true })
  backupsDir = path.join(store.dir, 'backups')
  log.lines = []
  handlers.clear()
  registerSavesIpc(null)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  process.env.LOCALAPPDATA = savedLocalAppData
  fs.rmSync(root, { recursive: true, force: true })
})

describe('saves:list-worlds', () => {
  it('finds a world in each of the three layouts, newest first, and nothing that is not a world', () => {
    makeOld(); makeMid(); makeNew(); makeNotWorlds()
    const worlds = call('saves:list-worlds')
    expect(worlds.map(w => w.name)).toEqual(['new', 'mid', 'old'])
    expect(worlds.map(w => w.lastModified)).toEqual(['2026-10-27T12:05:00.000Z', '2026-08-28T13:18:00.000Z', '2026-04-02T06:06:00.000Z'])
  })

  it('a world is its flat files and its own folder, without the game\'s previous save and rotating backups', () => {
    makeOld(); makeMid(); makeNew()
    const byName = Object.fromEntries(call('saves:list-worlds').map(w => [w.name, w]))
    expect(byName.new.files.map(f => f.filename).sort()).toEqual(NEW_FILES)
    expect(byName.mid.files.map(f => f.filename).sort()).toEqual(MID_FILES)
    expect(byName.old.files.map(f => f.filename).sort()).toEqual(OLD_FILES)
    for (const world of Object.values(byName)) {
      expect(world.totalSize).toBe(world.files.reduce((sum, f) => sum + f.size, 0))
      for (const f of world.files) expect(f.size).toBe(fs.statSync(path.join(saveDir, f.filename)).size)
    }
  })

  it('only worlds the game keeps in folders (a save folder of today): they are found', () => {
    makeNew()
    expect(call('saves:list-worlds').map(w => w.name)).toEqual(['new'])
  })

  it('no save folder, or an empty one: an empty list', () => {
    expect(call('saves:list-worlds')).toEqual([])
    fs.rmSync(path.join(root, 'Local'), { recursive: true, force: true })
    expect(call('saves:list-worlds')).toEqual([])
  })
})

describe('saves:backup', () => {
  it('copies every file of the chosen worlds to where a restore finds it, and records what it holds', () => {
    makeOld(); makeMid(); makeNew(); makeNotWorlds()
    const result = call('saves:backup', ['new', 'mid'])

    expect(manualBackups()).toHaveLength(1)
    expect(autoBackups()).toEqual([])
    const name = manualBackups()[0]
    expect(result.path).toBe(path.join(backupsDir, name))
    expect(tree(path.join(backupsDir, name))).toEqual([
      'backup.json',
      ...MID_FILES.map(f => `worlds/mid/${f}`),
      ...NEW_FILES.map(f => `worlds/new/${f}`),
    ].sort())
    expect(read('worlds/new/new/Save_new.sav', result.path)).toBe('NEW main')
    expect(read('worlds/new/new/Host_Offline.sav', result.path)).toBe('NEW Host_Offline.sav')
    expect(read('worlds/mid/Save_mid.sav', result.path)).toBe('MID main')
    expect(read('worlds/mid/mid/NodeAIData.sav', result.path)).toBe('MID NodeAIData.sav')

    const meta = metaOf(name)
    expect(meta).toMatchObject({ type: 'save_backup', version: 2, savePath: saveDir, timestamp: result.timestamp })
    expect(meta.auto).toBeUndefined()
    expect(meta.worlds.map(w => w.name)).toEqual(['new', 'mid'])
    expect(meta.worlds[0].files.map(f => f.filename).sort()).toEqual(NEW_FILES)
    const sizeOf = (files) => files.reduce((sum, f) => sum + fs.statSync(path.join(saveDir, f)).size, 0)
    expect(meta.totalSize).toBe(sizeOf(NEW_FILES) + sizeOf(MID_FILES))
    expect(result.totalSize).toBe(meta.totalSize)
    expect(result.worlds).toEqual(meta.worlds)
    // The save folder itself is only read
    expect(read('new/Save_new_BK_.sav')).toBe('NEW previous save')
    expect(exists('new/_Backup/10/Save_new.sav')).toBe(true)
  })

  it('a chosen world whose save is gone: fails naming it and leaves no backup behind', () => {
    makeOld()
    const err = outcome(() => call('saves:backup', ['old', 'vanished']))
    expect(err.message).toBe('World save not found: vanished')
    expect(backupNames()).toEqual([])
    expect(call('saves:list-backups')).toEqual([])
  })

  it('a copy that fails partway leaves no backup behind', () => {
    makeNew()
    const realCopy = fs.copyFileSync
    let copies = 0
    vi.spyOn(fs, 'copyFileSync').mockImplementation((...args) => {
      if (++copies === 4) throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' })
      return realCopy.apply(fs, args)
    })
    const err = outcome(() => call('saves:backup', ['new']))
    expect(err.message).toMatch(/^ENOSPC/)
    expect(copies).toBe(4)
    expect(backupNames()).toEqual([])
  })

  it('names that are not plain names are refused before anything is created', () => {
    makeOld()
    for (const bad of [['..\\old'], ['old/..'], ['old', ''], 'old', []]) {
      expect(outcome(() => call('saves:backup', bad))).toBeInstanceOf(Error)
    }
    expect(fs.existsSync(backupsDir)).toBe(false)
  })

  it('two backups in the same second get a folder each', () => {
    makeOld()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T('2026-12-01T10:00:00.250Z'))
    const first = call('saves:backup', ['old'])
    vi.setSystemTime(T('2026-12-01T10:00:00.900Z'))
    const second = call('saves:backup', ['old'])
    expect(manualBackups()).toEqual(['save_backup_2026-12-01T10-00-00', 'save_backup_2026-12-01T10-00-00_2'])
    expect(second.path).not.toBe(first.path)
    expect(call('saves:list-backups').map(b => b.name).sort()).toEqual(manualBackups())
    for (const b of manualBackups()) expect(read('worlds/old/Save_old.sav', path.join(backupsDir, b))).toBe('OLD main')
  })
})

describe('saves:auto-backup', () => {
  it('backs up every world whichever way it is kept, marked automatic', () => {
    makeOld(); makeMid(); makeNew(); makeNotWorlds()
    const result = call('saves:auto-backup')
    expect(autoBackups()).toHaveLength(1)
    expect(manualBackups()).toEqual([])
    const name = autoBackups()[0]
    expect(result).toMatchObject({ path: path.join(backupsDir, name), worlds: 3 })
    const meta = metaOf(name)
    expect(meta).toMatchObject({ type: 'save_backup', version: 2, auto: true })
    expect(meta.worlds.map(w => w.name).sort()).toEqual(['mid', 'new', 'old'])
    expect(tree(path.join(backupsDir, name, 'worlds'))).toEqual([
      ...MID_FILES.map(f => `mid/${f}`), ...NEW_FILES.map(f => `new/${f}`), ...OLD_FILES.map(f => `old/${f}`),
    ].sort())
  })

  it('only worlds the game keeps in folders: backed up, not skipped as "no worlds"', () => {
    makeNew()
    expect(call('saves:auto-backup')).toMatchObject({ worlds: 1 })
    expect(read('worlds/new/new/Save_new.sav', path.join(backupsDir, autoBackups()[0]))).toBe('NEW main')
  })

  it('keeps the newest five automatic backups and never a manual one', () => {
    makeOld()
    fs.mkdirSync(backupsDir, { recursive: true })
    for (let day = 1; day <= 6; day++) fs.mkdirSync(path.join(backupsDir, `save_backup_auto_2026-11-0${day}T08-00-00`))
    fs.mkdirSync(path.join(backupsDir, 'save_backup_2026-01-01T08-00-00'))
    call('saves:auto-backup')
    expect(autoBackups()).toHaveLength(5)
    expect(autoBackups().slice(0, 4)).toEqual([3, 4, 5, 6].map(day => `save_backup_auto_2026-11-0${day}T08-00-00`))
    expect(manualBackups()).toEqual(['save_backup_2026-01-01T08-00-00'])
  })

  it('the clock was ahead when earlier automatic backups were made: the new one is not the one that goes', () => {
    makeOld()
    fs.mkdirSync(backupsDir, { recursive: true })
    for (let day = 1; day <= 5; day++) fs.mkdirSync(path.join(backupsDir, `save_backup_auto_2031-01-0${day}T08-00-00`))
    const result = call('saves:auto-backup')
    expect(autoBackups()).toHaveLength(5)
    expect(fs.existsSync(result.path)).toBe(true)
    expect(read('worlds/old/Save_old.sav', result.path)).toBe('OLD main')
    expect(fs.existsSync(path.join(backupsDir, 'save_backup_auto_2031-01-01T08-00-00'))).toBe(false)
  })

  it('records with a sequence number so large that the next one is no larger (edited by hand): the new backup still stays', () => {
    makeOld()
    for (let day = 1; day <= 5; day++) {
      const dir = path.join(backupsDir, `save_backup_auto_2031-01-0${day}T08-00-00`)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({ type: 'save_backup', version: 2, auto: true, seq: 1e300, worlds: [] }))
    }
    const result = call('saves:auto-backup')
    expect(autoBackups()).toHaveLength(5)
    expect(read('worlds/old/Save_old.sav', result.path)).toBe('OLD main')
  })

  it('nothing to back up: a skipped marker, never an error', () => {
    makeNotWorlds()
    expect(call('saves:auto-backup')).toEqual({ skipped: true, reason: 'no-worlds' })
    fs.rmSync(path.join(root, 'Local'), { recursive: true, force: true })
    expect(call('saves:auto-backup')).toEqual({ skipped: true, reason: 'no-save-path' })
    expect(backupNames()).toEqual([])
  })
})

describe('saves:restore-backup', () => {
  /** A backup folder made by hand: files as { 'rel/path': 'content' } per world, and its backup.json (pass meta: null for none). */
  function makeBackup(dirName, worlds, meta = {}) {
    const dir = path.join(backupsDir, dirName)
    const listed = []
    for (const [world, files] of Object.entries(worlds)) {
      const recorded = []
      for (const [rel, content] of Object.entries(files)) {
        const file = path.join(dir, 'worlds', world, rel)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
        recorded.push({ filename: rel, size: Buffer.byteLength(content) })
      }
      listed.push({ name: world, files: recorded })
    }
    if (meta) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({
        type: 'save_backup', version: 2, timestamp: dirName.replace(/^save_backup_(auto_)?/, ''), date: '2026-11-28T19:27:00.000Z',
        savePath: saveDir, worlds: listed, totalSize: 0, ...meta,
      }))
    }
    return dir
  }
  /** A backup the way HZMM up to 1.7.4 wrote it: the three flat files only. */
  const makeVersion1Backup = (world, stamp = '2026-11-28T19-27-00') => makeBackup(`save_backup_${stamp}`, {
    [world]: Object.fromEntries([`Save_${world}.sav`, `${world}_CharPreview.sav`, `${world}_Foliage.sav`].map(f => [f, `BACKED UP ${f}`])),
  }, { version: 1, mods: ['SomeMod_P.pak'] })
  const warnings = () => log.lines.filter(([level]) => level === 'warn').map(([, m]) => m)
  const kindOf = (n) => { try { return metaOf(n).kind } catch { return undefined } }
  const beforeRestore = () => autoBackups().filter(n => kindOf(n) === 'before-restore')
  const temps = () => tree(saveDir).filter(f => f.endsWith('.hzmm-tmp'))

  it('a backup goes back file by file; what it replaces is kept in an automatic backup first', () => {
    makeMid(); makeNew(); makeOld()
    const backup = call('saves:backup', ['new', 'mid'])
    // The player plays on: every file of both worlds changes
    for (const f of [...NEW_FILES, ...MID_FILES]) put(f, `LATER ${f}`, T('2026-11-30T20:00:00Z'))
    put('new/Save_new_BK_.sav', 'LATER previous save', T('2026-11-30T19:58:00Z'))

    const result = call('saves:restore-backup', backup.path)

    expect(result).toEqual({ restored: true, worlds: expect.arrayContaining(['new', 'mid']), mods: [] })
    expect(result.worlds).toHaveLength(2)
    expect(read('new/Save_new.sav')).toBe('NEW main')
    for (const f of COMPANIONS) expect(read(`new/${f}`)).toBe(`NEW ${f}`)
    expect(read('Save_mid.sav')).toBe('MID main')
    for (const f of COMPANIONS) expect(read(`mid/${f}`)).toBe(`MID ${f}`)
    // No temp files, nothing else touched
    expect(temps()).toEqual([])
    expect(read('Save_old.sav')).toBe('OLD main')
    // The save is where it was, so the game's own copies beside it stay as they are
    expect(read('new/Save_new_BK_.sav')).toBe('LATER previous save')
    expect(read('Save_mid_BK_.sav')).toBe('MID previous save')
    expect(read('new/_Backup/10/Save_new.sav')).toBe('NEW rotation 10')

    // What was there before the restore
    expect(autoBackups()).toHaveLength(1)
    const kept = path.join(backupsDir, autoBackups()[0])
    expect(metaOf(autoBackups()[0])).toMatchObject({ version: 2, auto: true, kind: 'before-restore', seq: 1 })
    expect(metaOf(autoBackups()[0]).worlds.map(w => w.name).sort()).toEqual(['mid', 'new'])
    expect(read('worlds/new/new/Save_new.sav', kept)).toBe('LATER new/Save_new.sav')
    expect(read('worlds/mid/Save_mid.sav', kept)).toBe('LATER Save_mid.sav')
    expect(read('worlds/mid/mid/Host_Offline.sav', kept)).toBe('LATER mid/Host_Offline.sav')
    // This one backup also holds the game's previous saves: all a restore may remove
    expect(read('worlds/new/new/Save_new_BK_.sav', kept)).toBe('LATER previous save')
    expect(read('worlds/mid/Save_mid_BK_.sav', kept)).toBe('MID previous save')
    expect(log.lines.map(([, m]) => m).some(m => m.startsWith('Saves kept before restore: '))).toBe(true)
  })

  it('a 1.7.4 backup (flat files only) of a world the game has since moved into its folder: the folder\'s save makes way', () => {
    makeNew()
    const backup = makeVersion1Backup('new')

    const result = call('saves:restore-backup', backup)

    expect(result).toEqual({ restored: true, worlds: ['new'], mods: ['SomeMod_P.pak'] })
    // The backup's files, where they came from
    expect(read('Save_new.sav')).toBe('BACKED UP Save_new.sav')
    expect(read('new_CharPreview.sav')).toBe('BACKED UP new_CharPreview.sav')
    expect(read('new_Foliage.sav')).toBe('BACKED UP new_Foliage.sav')
    // One main save only: the newer one in the folder is gone, and the game's previous save beside it
    expect(exists('new/Save_new.sav')).toBe(false)
    expect(exists('new/Save_new_BK_.sav')).toBe(false)
    // The rest of the folder, which that backup never held, is left alone
    for (const f of COMPANIONS) expect(read(`new/${f}`)).toBe(`NEW ${f}`)
    expect(read('new/_Backup/0/Save_new.sav')).toBe('NEW rotation 0')
    // ...and the state that made way is in the automatic backup
    expect(autoBackups()).toHaveLength(1)
    const kept = path.join(backupsDir, autoBackups()[0])
    expect(read('worlds/new/new/Save_new.sav', kept)).toBe('NEW main')
    expect(read('worlds/new/new/Save_new_BK_.sav', kept)).toBe('NEW previous save')
    expect(tree(path.join(kept, 'worlds'))).toEqual([...NEW_FILES, 'new/Save_new_BK_.sav'].map(f => `new/${f}`).sort())
    expect(warnings()).toEqual([])
  })

  it('...and that automatic backup puts the folder\'s save back: the flat one makes way in turn', () => {
    makeNew()
    call('saves:restore-backup', makeVersion1Backup('new'))
    const kept = path.join(backupsDir, autoBackups()[0])
    put('Save_new_BK_.sav', 'a previous save beside the flat one')

    call('saves:restore-backup', kept)

    expect(read('new/Save_new.sav')).toBe('NEW main')
    expect(read('new/Save_new_BK_.sav')).toBe('NEW previous save') // as it was, the game's previous save too
    expect(exists('Save_new.sav')).toBe(false)
    expect(exists('Save_new_BK_.sav')).toBe(false)
    for (const f of COMPANIONS) expect(read(`new/${f}`)).toBe(`NEW ${f}`)
    expect(read('new_CharPreview.sav')).toBe('NEW old flat preview')
    // What made way this time (the flat save and the previous save beside it) is in the backup made first
    const madeFirst = path.join(backupsDir, autoBackups().find(n => path.join(backupsDir, n) !== kept))
    expect(read('worlds/new/Save_new.sav', madeFirst)).toBe('BACKED UP Save_new.sav')
    expect(read('worlds/new/Save_new_BK_.sav', madeFirst)).toBe('a previous save beside the flat one')
  })

  it('a 1.7.4 backup of a world that is still flat: overwritten in place, as it always was', () => {
    makeOld()
    call('saves:restore-backup', makeVersion1Backup('old'))
    expect(OLD_FILES.map(f => read(f))).toEqual(OLD_FILES.map(f => `BACKED UP ${f}`))
    expect(tree(saveDir)).toEqual([...OLD_FILES].sort())
    expect(read('worlds/old/Save_old.sav', path.join(backupsDir, autoBackups()[0]))).toBe('OLD main')
  })

  it('a backup that holds the main save in both places goes back as it is: nothing makes way', () => {
    makeNew()
    const backup = makeBackup('save_backup_2026-11-29T10-00-00', { new: { 'Save_new.sav': 'BACKED UP flat', 'new/Save_new.sav': 'BACKED UP in folder' } })
    call('saves:restore-backup', backup)
    expect(read('Save_new.sav')).toBe('BACKED UP flat')
    expect(read('new/Save_new.sav')).toBe('BACKED UP in folder')
    expect(read('new/Save_new_BK_.sav')).toBe('NEW previous save')
  })

  it('what makes way is never a file the backup itself puts back', () => {
    makeNew()
    // The flat main save, and a previous save in the folder: both are this backup's
    const backup = makeBackup('save_backup_2026-11-29T10-00-00', { new: { 'Save_new.sav': 'BACKED UP flat', 'new/Save_new_BK_.sav': 'BACKED UP previous save' } })
    call('saves:restore-backup', backup)
    expect(read('Save_new.sav')).toBe('BACKED UP flat')
    expect(read('new/Save_new_BK_.sav')).toBe('BACKED UP previous save')
    expect(exists('new/Save_new.sav')).toBe(false) // the folder's main save did make way
  })

  it('what is left of a world whose main save is gone is kept before the restore too', () => {
    makeNew(); makeOld()
    const backup = call('saves:backup', ['new', 'old'])
    // "new" loses its main save (the previous saves are all that is left); "old" is played on
    fs.rmSync(path.join(saveDir, 'new', 'Save_new.sav'))
    put('Save_new_BK_.sav', 'all that is left, flat')
    put('Save_old.sav', 'LATER old main')

    const result = call('saves:restore-backup', backup.path)

    expect(result.worlds.sort()).toEqual(['new', 'old'])
    expect(read('new/Save_new.sav')).toBe('NEW main')
    expect(read('Save_old.sav')).toBe('OLD main')
    // Both worlds are in the backup made first, "new" with the previous saves that were all it had
    expect(autoBackups()).toHaveLength(1)
    const kept = path.join(backupsDir, autoBackups()[0])
    expect(metaOf(autoBackups()[0]).worlds.map(w => w.name).sort()).toEqual(['new', 'old'])
    expect(read('worlds/new/Save_new_BK_.sav', kept)).toBe('all that is left, flat')
    expect(read('worlds/new/new/Save_new_BK_.sav', kept)).toBe('NEW previous save')
    expect(read('worlds/old/Save_old.sav', kept)).toBe('LATER old main')
    // The flat previous save was in the other place from the restored save: it made way, its copy kept
    expect(exists('Save_new_BK_.sav')).toBe(false)
    expect(read('new/Save_new_BK_.sav')).toBe('NEW previous save')
    expect(warnings()).toEqual([])
  })

  it('a previous save that is all there is of a world is kept before a backup holding one writes over it', () => {
    put('new/Save_new_BK_.sav', 'the only survivor')
    const backup = makeBackup('save_backup_auto_2026-11-29T10-00-00', { new: { 'new/Save_new.sav': 'BACKED UP main', 'new/Save_new_BK_.sav': 'BACKED UP previous save' } }, { auto: true, kind: 'before-restore', seq: 1 })
    call('saves:restore-backup', backup)
    expect(read('new/Save_new_BK_.sav')).toBe('BACKED UP previous save')
    const madeFirst = path.join(backupsDir, autoBackups().find(n => path.join(backupsDir, n) !== backup))
    expect(read('worlds/new/new/Save_new_BK_.sav', madeFirst)).toBe('the only survivor')
  })

  it.skipIf(!onWindows)('a backup whose world is spelled in other letter case than the save on disk: that save is kept first all the same', () => {
    put('Save_Camp.sav', 'LATER main, spelled Camp')
    const backup = makeVersion1Backup('CAMP')

    call('saves:restore-backup', backup)

    expect(read('Save_Camp.sav')).toBe('BACKED UP Save_CAMP.sav') // one file on Windows
    expect(fs.readdirSync(saveDir).filter(n => /^save_camp\.sav$/i.test(n))).toHaveLength(1)
    expect(autoBackups()).toHaveLength(1)
    expect(read('worlds/CAMP/Save_CAMP.sav', path.join(backupsDir, autoBackups()[0]))).toBe('LATER main, spelled Camp')
  })

  it.skipIf(!onWindows)('...and a main save spelled otherwise in the backup is still the main save: it does not make way for itself', () => {
    makeNew()
    const backup = makeBackup('save_backup_2026-11-29T10-00-00', { new: { 'new/save_NEW.sav': 'BACKED UP in folder' } })
    call('saves:restore-backup', backup)
    expect(read('new/Save_new.sav')).toBe('BACKED UP in folder')
    expect(read('new/Save_new_BK_.sav')).toBe('NEW previous save')
  })

  it.skipIf(!onWindows)('a world whose folder is a junction to another drive: listed, backed up, and kept before a restore', () => {
    const elsewhere = path.join(root, 'other drive', 'new')
    makeNew()
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true })
    fs.renameSync(path.join(saveDir, 'new'), elsewhere)
    fs.symlinkSync(elsewhere, path.join(saveDir, 'new'), 'junction')

    expect(call('saves:list-worlds').map(w => w.name)).toEqual(['new'])
    const backup = call('saves:backup', ['new'])
    expect(read('worlds/new/new/Save_new.sav', backup.path)).toBe('NEW main')
    fs.writeFileSync(path.join(elsewhere, 'Save_new.sav'), 'LATER main')

    call('saves:restore-backup', backup.path)

    expect(fs.readFileSync(path.join(elsewhere, 'Save_new.sav'), 'utf8')).toBe('NEW main')
    expect(read('worlds/new/new/Save_new.sav', path.join(backupsDir, autoBackups()[0]))).toBe('LATER main')
  })

  it('no file of the backup\'s worlds is there now: restored without an automatic backup', () => {
    makeNew()
    const backup = call('saves:backup', ['new'])
    fs.rmSync(path.join(saveDir, 'new'), { recursive: true })
    fs.rmSync(path.join(saveDir, 'new_CharPreview.sav'))
    fs.rmSync(path.join(saveDir, 'new_Foliage.sav'))
    call('saves:restore-backup', backup.path)
    expect(tree(saveDir)).toEqual(NEW_FILES)
    expect(autoBackups()).toEqual([])
  })

  it('the current saves cannot be backed up first: nothing is restored, nothing is left behind', () => {
    makeNew()
    const backup = call('saves:backup', ['new'])
    put('new/Save_new.sav', 'LATER main')
    const before = tree(saveDir).map(f => [f, read(f)])
    const realCopy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, ...rest) => {
      if (String(dest).startsWith(path.join(backupsDir, 'save_backup_auto_'))) {
        throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' })
      }
      return realCopy.call(fs, src, dest, ...rest)
    })

    const err = outcome(() => call('saves:restore-backup', backup.path))

    expect(err.message).toBe('Nothing was restored: the current saves could not be backed up first (ENOSPC: no space left on device, copyfile)')
    expect(tree(saveDir).map(f => [f, read(f)])).toEqual(before)
    expect(autoBackups()).toEqual([])
  })

  it('a folder of the world that cannot be read: nothing is restored (its files could not be kept first)', () => {
    makeNew()
    const backup = call('saves:backup', ['new'])
    put('new/Save_new.sav', 'LATER main')
    const realReaddir = fs.readdirSync
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
      if (String(dir) === path.join(saveDir, 'new')) throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
      return realReaddir.call(fs, dir, ...rest)
    })
    const err = outcome(() => call('saves:restore-backup', backup.path))
    expect(err.message).toBe('Nothing was restored: the current saves could not be backed up first (Could not read new: EACCES: permission denied, scandir)')
    expect(read('new/Save_new.sav')).toBe('LATER main')
    expect(autoBackups()).toEqual([])
  })

  it('a copy that fails partway: says which backup holds the saves from before, and leaves no temp file of its own', () => {
    makeNew()
    const backup = call('saves:backup', ['new'])
    put('new/Save_new.sav', 'LATER main')
    const realCopy = fs.copyFileSync
    let intoSaves = 0
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, ...rest) => {
      if (String(dest).startsWith(saveDir) && ++intoSaves === 3) {
        // The disk fills up with the temp file half written
        fs.writeFileSync(dest, 'half a file')
        throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' })
      }
      return realCopy.call(fs, src, dest, ...rest)
    })

    const err = outcome(() => call('saves:restore-backup', backup.path))

    expect(autoBackups()).toHaveLength(1)
    expect(err.message).toBe(`The restore stopped partway (ENOSPC: no space left on device, copyfile). The saves from before it are in the backup ${autoBackups()[0]}.`)
    expect(read('worlds/new/new/Save_new.sav', path.join(backupsDir, autoBackups()[0]))).toBe('LATER main')
    expect(temps()).toEqual([])
  })

  it('a file of the player\'s own beside a save (Save_old.sav.tmp, a copy kept by hand) is not written over or removed', () => {
    makeOld()
    put('Save_old.sav.tmp', 'a copy the player kept')
    call('saves:restore-backup', makeVersion1Backup('old'))
    expect(read('Save_old.sav')).toBe('BACKED UP Save_old.sav')
    expect(read('Save_old.sav.tmp')).toBe('a copy the player kept')

    // ...nor when the restore fails
    const realCopy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, ...rest) => {
      if (String(dest).startsWith(saveDir)) throw Object.assign(new Error('EBUSY: resource busy or locked, copyfile'), { code: 'EBUSY' })
      return realCopy.call(fs, src, dest, ...rest)
    })
    expect(outcome(() => call('saves:restore-backup', makeVersion1Backup('old', '2026-11-29T08-00-00'))).message).toMatch(/^The restore stopped partway/)
    expect(read('Save_old.sav.tmp')).toBe('a copy the player kept')
  })

  it('the save that is to make way changed while the restore ran: it stays, and the restore says so', () => {
    makeNew()
    const backup = makeVersion1Backup('new')
    const realCopy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, ...rest) => {
      const done = realCopy.call(fs, src, dest, ...rest)
      // The game writes to the folder's save right after it was copied into the automatic backup
      if (String(dest).includes('save_backup_auto_') && String(dest).endsWith(path.join('new', 'Save_new.sav'))) put('new/Save_new.sav', 'NEW main, written on by the game')
      return done
    })

    const err = outcome(() => call('saves:restore-backup', backup))

    expect(err.message).toBe('The backup was put back, but new/Save_new.sav changed meanwhile and was left where it is, beside the restored save. Close the game, then restore again.')
    expect(read('Save_new.sav')).toBe('BACKED UP Save_new.sav')
    expect(read('new/Save_new.sav')).toBe('NEW main, written on by the game') // not removed: its copy is of an older state
    expect(exists('new/Save_new_BK_.sav')).toBe(false) // this one's copy was whole
    expect(read('worlds/new/new/Save_new.sav', path.join(backupsDir, autoBackups()[0]))).toBe('NEW main')
  })

  it('a backup without its backup.json was never finished: refused before anything is touched', () => {
    makeOld()
    const backup = makeBackup('save_backup_2026-11-29T10-00-00', { old: { 'old_CharPreview.sav': 'copied before the process ended' } }, null)
    const err = outcome(() => call('saves:restore-backup', backup))
    expect(err.message).toBe('This backup was not finished (its backup.json is missing or unreadable), so it was not restored')
    expect(read('old_CharPreview.sav')).toBe('OLD preview')
    expect(autoBackups()).toEqual([])
    // An unreadable one is no better
    fs.writeFileSync(path.join(backup, 'backup.json'), '{ "type": "save_backup", "worl')
    expect(outcome(() => call('saves:restore-backup', backup)).message).toMatch(/^This backup was not finished/)
  })

  it('a backup that lacks a file its record lists, or holds it cut short: refused before anything is touched', () => {
    makeNew()
    const backup = call('saves:backup', ['new'])
    put('new/Save_new.sav', 'LATER main')
    const main = path.join(backup.path, 'worlds', 'new', 'new', 'Save_new.sav')

    fs.writeFileSync(main, 'NEW m') // cut short
    expect(outcome(() => call('saves:restore-backup', backup.path)).message).toBe('This backup is not complete (new/new/Save_new.sav is missing or cut short), so it was not restored')
    fs.rmSync(main)
    expect(outcome(() => call('saves:restore-backup', backup.path)).message).toBe('This backup is not complete (new/new/Save_new.sav is missing or cut short), so it was not restored')

    expect(read('new/Save_new.sav')).toBe('LATER main')
    expect(autoBackups()).toEqual([])
  })

  it('a 1.7.4 backup recorded sizes before it copied: a size that differs does not stop it, a missing file does', () => {
    makeOld()
    const backup = makeVersion1Backup('old')
    const record = JSON.parse(fs.readFileSync(path.join(backup, 'backup.json'), 'utf8'))
    record.worlds[0].files[0].size += 100
    fs.writeFileSync(path.join(backup, 'backup.json'), JSON.stringify(record))
    call('saves:restore-backup', backup)
    expect(read('Save_old.sav')).toBe('BACKED UP Save_old.sav')

    fs.rmSync(path.join(backup, 'worlds', 'old', 'Save_old.sav'))
    expect(outcome(() => call('saves:restore-backup', backup)).message).toBe('This backup is not complete (old/Save_old.sav is missing or cut short), so it was not restored')
  })

  it('restoring an automatic backup: it is read to the end, and it stays when the others are trimmed to five', () => {
    makeOld()
    fs.mkdirSync(backupsDir, { recursive: true })
    for (let day = 2; day <= 7; day++) fs.mkdirSync(path.join(backupsDir, `save_backup_auto_2026-11-0${day}T08-00-00`))
    const oldest = makeBackup('save_backup_auto_2026-11-01T08-00-00', { old: Object.fromEntries(OLD_FILES.map(f => [f, `BACKED UP ${f}`])) }, { version: 1, auto: true })

    call('saves:restore-backup', oldest)

    expect(OLD_FILES.map(f => read(f))).toEqual(OLD_FILES.map(f => `BACKED UP ${f}`))
    // Of the backups made before a profile was applied: the one restored, and the four newest of the rest
    expect(autoBackups().filter(n => !beforeRestore().includes(n))).toEqual([1, 4, 5, 6, 7].map(day => `save_backup_auto_2026-11-0${day}T08-00-00`))
    // ...and apart from those, the one this restore made
    expect(beforeRestore()).toHaveLength(1)
    expect(read('worlds/old/Save_old.sav', path.join(backupsDir, beforeRestore()[0]))).toBe('OLD main')
  })

  it('what a restore set aside is not pushed out by the backups made before profiles are applied', () => {
    makeOld()
    const backup = call('saves:backup', ['old'])
    put('Save_old.sav', 'LATER main')
    call('saves:restore-backup', backup.path)
    const setAside = beforeRestore()
    expect(setAside).toHaveLength(1)

    vi.useFakeTimers({ toFake: ['Date'] })
    for (let n = 1; n <= 7; n++) {
      vi.setSystemTime(T(`2026-12-02T10:0${n}:00Z`))
      call('saves:auto-backup')
    }

    expect(beforeRestore()).toEqual(setAside)
    expect(read('worlds/old/Save_old.sav', path.join(backupsDir, setAside[0]))).toBe('LATER main')
    expect(autoBackups().filter(n => !setAside.includes(n))).toHaveLength(5)
  })

  it('only the three newest of what restores set aside are kept, by the order they were made in, whatever the clock said', () => {
    makeOld()
    const backup = call('saves:backup', ['old'])
    vi.useFakeTimers({ toFake: ['Date'] })
    // Three restores while the clock is years ahead, then two with it put right
    const times = ['2031-01-01T08:00:00Z', '2031-01-02T08:00:00Z', '2031-01-03T08:00:00Z', '2026-12-02T08:00:00Z', '2026-12-02T09:00:00Z']
    const made = []
    for (const [n, time] of times.entries()) {
      vi.setSystemTime(T(time))
      put('Save_old.sav', `state ${n + 1}`)
      call('saves:restore-backup', backup.path)
      made.push(beforeRestore().find(name => !made.includes(name)))
    }

    // The first two made are gone, although their names are "newer" than the last two
    expect(beforeRestore().sort()).toEqual(made.slice(2).sort())
    expect(made.slice(2).map(name => read('worlds/old/Save_old.sav', path.join(backupsDir, name)))).toEqual(['state 3', 'state 4', 'state 5'])
    expect(made.slice(2).map(name => metaOf(name).seq)).toEqual([3, 4, 5])
  })

  it('...nor can a record with an absurd sequence number make what this restore set aside the one that goes', () => {
    makeOld()
    const backup = call('saves:backup', ['old'])
    put('Save_old.sav', 'LATER main')
    for (let day = 1; day <= 3; day++) {
      makeBackup(`save_backup_auto_2031-01-0${day}T08-00-00`, { old: { 'Save_old.sav': `set aside in 2031, ${day}` } }, { auto: true, kind: 'before-restore', seq: 1e300 })
    }

    call('saves:restore-backup', backup.path)

    const setAsideNow = beforeRestore().filter(n => !n.startsWith('save_backup_auto_2031-'))
    expect(setAsideNow).toHaveLength(1)
    expect(read('worlds/old/Save_old.sav', path.join(backupsDir, setAsideNow[0]))).toBe('LATER main')
    expect(beforeRestore()).toHaveLength(3)
  })

  it('a hand-edited backup: only this world\'s own flat files and its own folder are put back, by plain names', () => {
    makeOld()
    put('Save_other.sav', 'OTHER main')
    const backup = makeBackup('save_backup_2026-11-28T19-27-00', {
      old: {
        'Save_old.sav': 'BACKED UP main',
        'old/Host_Offline.sav': 'BACKED UP host',
        'old/deeper/extra.sav': 'BACKED UP extra',
        'Save_other.sav': 'another world\'s main save',
        'other/Save_other.sav': 'another world\'s folder',
        'notes.txt': 'not a save of this world',
        'bad..name.sav': 'not a plain name',
      },
    })
    fs.writeFileSync(path.join(backup, 'worlds', 'not-a-folder.sav'), 'x')

    const result = call('saves:restore-backup', backup)

    expect(result.worlds).toEqual(['old'])
    expect(read('Save_old.sav')).toBe('BACKED UP main')
    expect(read('old/Host_Offline.sav')).toBe('BACKED UP host')
    expect(read('old/deeper/extra.sav')).toBe('BACKED UP extra')
    expect(read('Save_other.sav')).toBe('OTHER main')
    expect(exists('other')).toBe(false)
    expect(exists('notes.txt')).toBe(false)
    expect(exists('bad..name.sav')).toBe(false)
    expect(exists('not-a-folder.sav')).toBe(false)
  })

  it('a path outside the backups folder, or a folder that is not a backup: refused, nothing touched', () => {
    makeOld()
    const outside = path.join(root, 'elsewhere')
    fs.mkdirSync(path.join(outside, 'worlds', 'old'), { recursive: true })
    fs.writeFileSync(path.join(outside, 'worlds', 'old', 'Save_old.sav'), 'from outside')
    expect(outcome(() => call('saves:restore-backup', outside)).message).toBe('Invalid backup path')
    expect(outcome(() => call('saves:restore-backup', path.join(backupsDir, '..', '..', '..', 'elsewhere'))).message).toBe('Invalid backup path')
    fs.mkdirSync(path.join(backupsDir, 'save_backup_empty'), { recursive: true })
    expect(outcome(() => call('saves:restore-backup', path.join(backupsDir, 'save_backup_empty'))).message).toBe('No worlds directory in backup')
    expect(read('Save_old.sav')).toBe('OLD main')
    expect(autoBackups()).toEqual([])
  })
})

// Review 2026-12-03 (Codex), finding 1. The list took a row's path from the
// row's backup.json when that named one, and Delete accepted the backups
// folder itself: one row with an edited record could delete every backup.
describe('which folder a backup row stands for', () => {
  /** Two backups of a world, the second with a record that names another folder as its own. */
  function twoBackupsOneLying(claimedPath) {
    makeOld()
    const first = call('saves:backup', ['old'])
    put('Save_old.sav', 'OLD main, later')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(Date.now() + 5000))
    const second = call('saves:backup', ['old'])
    vi.useRealTimers()
    const record = path.join(second.path, 'backup.json')
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), path: claimedPath(first), name: 'something else', legacy: true }))
    return { first, second }
  }

  it('the list gives each row its own folder, whatever its record says', () => {
    const { first, second } = twoBackupsOneLying(() => backupsDir)
    const rows = call('saves:list-backups')
    expect(rows.map(r => r.path).sort()).toEqual([first.path, second.path].sort())
    expect(rows.map(r => r.name).sort()).toEqual(manualBackups())
    expect(rows.every(r => r.legacy === false)).toBe(true)
    // The rest of the record still comes through.
    expect(rows.every(r => r.version === 2 && Array.isArray(r.worlds))).toBe(true)
  })

  it.each([
    ['the backups folder itself', () => backupsDir],
    ['another backup', (first) => first.path],
  ])('deleting the row whose record names %s deletes that row only', (_what, claimedPath) => {
    const { first, second } = twoBackupsOneLying(claimedPath)
    const row = call('saves:list-backups').find(r => r.path === second.path)

    expect(call('saves:delete-backup', row.path)).toBe(true)

    expect(manualBackups()).toEqual([path.basename(first.path)])
    expect(read('worlds/old/Save_old.sav', first.path)).toBe('OLD main')
  })

  it('Delete only ever takes one backup folder', () => {
    makeOld()
    const backup = call('saves:backup', ['old'])
    fs.mkdirSync(path.join(backupsDir, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(backupsDir, 'save_backup_a_file.zip'), 'a file the player keeps here')
    const refused = [
      path.join(backupsDir, 'save_backup_a_file.zip'),
      backupsDir,
      backupsDir + path.sep,
      path.join(backup.path, '..'),
      path.join(backup.path, 'worlds'),
      path.join(backup.path, 'worlds', 'old'),
      path.join(backup.path, 'backup.json'),
      path.join(backupsDir, 'notes'),
      path.join(backupsDir, 'save_backup_never_made'),
      store.dir,
      root,
      '',
      null,
      42,
    ]
    for (const target of refused) expect(call('saves:delete-backup', target), String(target)).toBe(false)
    expect(manualBackups()).toEqual([path.basename(backup.path), 'save_backup_a_file.zip'])
    expect(tree(backup.path)).toEqual(['backup.json', ...OLD_FILES.map(f => `worlds/old/${f}`)].sort())
    expect(fs.existsSync(path.join(backupsDir, 'notes'))).toBe(true)
    expect(fs.existsSync(path.join(backupsDir, 'save_backup_a_file.zip'))).toBe(true)

    // The folder itself, however the path is spelled.
    expect(call('saves:delete-backup', onWindows ? backup.path.toUpperCase() : backup.path)).toBe(true)
    expect(manualBackups()).toEqual(['save_backup_a_file.zip'])
  })

  it('Restore takes one backup folder too: not the backups folder, nor a folder inside a backup', () => {
    makeOld()
    const backup = call('saves:backup', ['old'])
    // A whole backup planted inside another one's folder.
    const nested = path.join(backup.path, 'save_backup_nested')
    const copy = path.join(root, 'copy-of-backup')
    fs.cpSync(backup.path, copy, { recursive: true })
    fs.renameSync(copy, nested)
    put('Save_old.sav', 'OLD main, later')

    for (const target of [backupsDir, nested, path.join(backup.path, 'worlds')]) {
      expect(outcome(() => call('saves:restore-backup', target)).message, target).toBe('Invalid backup path')
    }
    expect(read('Save_old.sav')).toBe('OLD main, later')
    expect(autoBackups()).toEqual([])
  })
})

describe('worlds that are awkward on disk', () => {
  const warnings = () => log.lines.filter(([level]) => level === 'warn').map(([, m]) => m)
  /** The folder of `world` is there but cannot be listed. */
  function folderCannotBeRead(world) {
    const realReaddir = fs.readdirSync
    return vi.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
      if (String(dir) === path.join(saveDir, world)) throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
      return realReaddir.call(fs, dir, ...rest)
    })
  }

  it('a save found flat and a folder of the same name in other letter case are one world, not two', () => {
    put('Save_Camp.sav', 'CAMP main')
    put('camp/Save_camp.sav', 'CAMP main in its folder')
    put('camp/Host_Offline.sav', 'CAMP host')
    expect(call('saves:list-worlds')).toHaveLength(1)
  })

  it('a world whose folder cannot be read is still listed, but a backup of it fails, naming the folder, and leaves nothing behind', () => {
    makeMid(); makeOld()
    folderCannotBeRead('mid')
    expect(call('saves:list-worlds').map(w => w.name).sort()).toEqual(['mid', 'old'])
    const err = outcome(() => call('saves:backup', ['old', 'mid']))
    expect(err.message).toBe('Could not read mid: EACCES: permission denied, scandir')
    expect(backupNames()).toEqual([])
  })

  it('the automatic backup leaves out a world it cannot read in full, says so in the log, and backs up the others', () => {
    makeMid(); makeOld()
    folderCannotBeRead('mid')
    const result = call('saves:auto-backup')
    expect(result).toMatchObject({ worlds: 1 })
    expect(metaOf(autoBackups()[0]).worlds.map(w => w.name)).toEqual(['old'])
    expect(warnings()).toEqual(['Auto save backup: mid left out: Could not read mid: EACCES: permission denied, scandir'])
  })

  it('...and when it can read none of them in full: a skipped marker, no backup', () => {
    makeMid()
    folderCannotBeRead('mid')
    expect(call('saves:auto-backup')).toEqual({ skipped: true, reason: 'unreadable' })
    expect(backupNames()).toEqual([])
  })

  it('a backup records the size of each copy, so a save written while it was copied still matches its record', () => {
    makeOld()
    const realCopy = fs.copyFileSync
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dest, ...rest) => {
      // The game finished writing the save between the listing and the copy
      if (String(src).endsWith('Save_old.sav')) return fs.writeFileSync(dest, 'OLD main, and what the game wrote since')
      return realCopy.call(fs, src, dest, ...rest)
    })
    const backup = call('saves:backup', ['old'])
    vi.restoreAllMocks()
    const recorded = metaOf(path.basename(backup.path)).worlds[0].files.find(f => f.filename === 'Save_old.sav').size
    expect(recorded).toBe(Buffer.byteLength('OLD main, and what the game wrote since'))
    expect(backup.totalSize).toBe(metaOf(path.basename(backup.path)).worlds[0].files.reduce((sum, f) => sum + f.size, 0))
    // ...and a restore takes it for whole
    put('Save_old.sav', 'LATER main')
    call('saves:restore-backup', backup.path)
    expect(read('Save_old.sav')).toBe('OLD main, and what the game wrote since')
  })

  it('a temp file a cut-off restore left in a world folder is not taken into a backup', () => {
    makeNew()
    put('new/Save_new.sav.1a2b3c4d.hzmm-tmp', 'half a file')
    const backup = call('saves:backup', ['new'])
    expect(tree(path.join(backup.path, 'worlds')).filter(f => f.includes('hzmm-tmp'))).toEqual([])
    expect(tree(path.join(backup.path, 'worlds'))).toEqual(NEW_FILES.map(f => `new/${f}`).sort())
  })
})
