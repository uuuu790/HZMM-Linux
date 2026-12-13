import fs from 'fs'
import luaparse, { type ParseOptions } from 'luaparse'

// Syntax-only parse: no comments / locations / scope tracking. '5.3' is the
// newest grammar luaparse supports — Lua 5.4-only syntax (<const>, <close>)
// fails here, which is why assertLuaConfigSaveable skips files that already
// fail on disk instead of blocking them.
const PARSE_OPTIONS: ParseOptions = { luaVersion: '5.3', comments: false, scope: false, locations: false, ranges: false }

// Returns null when `text` parses as Lua, otherwise luaparse's message
// (e.g. "[3:0] '}' expected near '<eof>'").
export function getLuaSyntaxError(text: unknown): string | null {
  try {
    // Lua's loadfile skips a leading UTF-8 BOM; luaparse would reject it.
    luaparse.parse(String(text).replace(/^\uFEFF/, ''), PARSE_OPTIONS)
    return null
  } catch (err) {
    return (err as Error).message
  }
}

interface LuaNode { type: string; [field: string]: unknown }

// Names a settings file may read without defining them: UE4SS's key tables
// (`Key.F5`, `ModifierKey.CONTROL`), which hold constants only.
const LUA_READABLE_GLOBALS: ReadonlySet<string> = new Set(['Key', 'ModifierKey'])

// Globals of Lua itself: a settings file has no business replacing them.
const LUA_STANDARD_GLOBALS: ReadonlySet<string> = new Set([
  '_G', '_ENV', '_VERSION', 'assert', 'collectgarbage', 'coroutine', 'debug', 'dofile', 'error', 'getfenv',
  'getmetatable', 'io', 'ipairs', 'load', 'loadfile', 'loadstring', 'math', 'module', 'next', 'os', 'package',
  'pairs', 'pcall', 'print', 'rawequal', 'rawget', 'rawlen', 'rawset', 'require', 'select', 'setfenv',
  'setmetatable', 'string', 'table', 'tonumber', 'tostring', 'type', 'unpack', 'utf8', 'xpcall',
])

// Returns null when `text` is Lua that only holds data — values assigned to
// names of its own and a returned table, the shape of a mod's settings file —
// and otherwise what stands in the way. Calls, functions and control flow are
// out, and so is reading or writing any name the file did not define itself:
// `package.path = ...` is a plain assignment too, and decides which file the
// next `require` runs. Used where the text comes from outside (an imported
// profile): what is written into a mod folder under a settings file's name
// must not be a program.
export function getLuaDataError(text: unknown): string | null {
  let chunk: { body?: LuaNode[] }
  try {
    chunk = luaparse.parse(String(text).replace(/^\uFEFF/, ''), PARSE_OPTIONS) as { body?: LuaNode[] }
  } catch (err) {
    return (err as Error).message
  }
  const known = new Set<string>(LUA_READABLE_GLOBALS)
  const first = (nodes: unknown, check: (node: LuaNode) => string | null): string | null => {
    for (const node of (Array.isArray(nodes) ? nodes : []) as LuaNode[]) {
      const problem = check(node)
      if (problem) return problem
    }
    return null
  }
  const value = (node: LuaNode | null | undefined): string | null => {
    if (!node) return null
    switch (node.type) {
      case 'StringLiteral': case 'NumericLiteral': case 'BooleanLiteral': case 'NilLiteral':
        return null
      case 'Identifier':
        return known.has(node.name as string) ? null : `it reads "${String(node.name)}", which the file does not define`
      case 'MemberExpression':
        return value(node.base as LuaNode)
      case 'IndexExpression':
        return value(node.base as LuaNode) || value(node.index as LuaNode)
      case 'UnaryExpression':
        return value(node.argument as LuaNode)
      case 'BinaryExpression': case 'LogicalExpression':
        return value(node.left as LuaNode) || value(node.right as LuaNode)
      case 'TableConstructorExpression':
        return first(node.fields, field =>
          (field.type === 'TableKey' ? value(field.key as LuaNode) : null) || value(field.value as LuaNode))
      default:
        return `it holds code (${node.type})`
    }
  }
  return first(chunk.body, (statement) => {
    if (statement.type === 'ReturnStatement') return first(statement.arguments, value)
    if (statement.type !== 'LocalStatement' && statement.type !== 'AssignmentStatement') {
      return `it holds code (${statement.type})`
    }
    const problem = first(statement.init, value) || first(statement.variables, (target) => {
      if (target.type !== 'Identifier') {
        // a.b = …, a[k] = …: `a` must be a table the file made itself. The
        // key tables may be read, never written into.
        let root = target
        while (root.type !== 'Identifier' && root.base) root = root.base as LuaNode
        if (root.type === 'Identifier' && LUA_READABLE_GLOBALS.has(root.name as string)) return `it assigns into "${String(root.name)}"`
        return value(target)
      }
      const name = target.name as string
      if (statement.type === 'AssignmentStatement' && (LUA_STANDARD_GLOBALS.has(name) || LUA_READABLE_GLOBALS.has(name))) {
        return `it assigns to "${name}"`
      }
      return null
    })
    if (problem) return problem
    for (const target of (statement.variables as LuaNode[])) {
      if (target.type === 'Identifier') known.add(target.name as string)
    }
    return null
  })
}

// What makes a Lua file part of a mod's program rather than a table of values.
const LUA_CODE_NODES: ReadonlySet<string> = new Set([
  'FunctionDeclaration', 'CallExpression', 'CallStatement', 'StringCallExpression', 'TableCallExpression',
  'IfStatement', 'WhileStatement', 'DoStatement', 'RepeatStatement', 'ForNumericStatement', 'ForGenericStatement',
  'GotoStatement', 'LabelStatement', 'BreakStatement',
])

// Whether `text` is Lua with functions, calls or control flow in it — a script
// or a helper module, whatever its file is called. Used before a file on disk
// is replaced by a profile's values: a file that holds code is not a settings
// file, and is left as it is. (Looser than getLuaDataError on purpose: a
// settings table that merely names a global of its mod is still settings.)
// Text that does not parse — broken, or Lua 5.4 syntax luaparse does not know —
// counts when it has the word `function` in it.
export function luaHoldsCode(text: unknown): boolean {
  const source = String(text).replace(/^\uFEFF/, '')
  let chunk: unknown
  try {
    chunk = luaparse.parse(source, PARSE_OPTIONS)
  } catch {
    return /\bfunction\b/.test(source)
  }
  const holds = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(holds)
    if (!node || typeof node !== 'object') return false
    if (LUA_CODE_NODES.has((node as LuaNode).type)) return true
    return Object.values(node).some(holds)
  }
  return holds(chunk)
}

// Refuse a *.lua config write whose new content no longer parses — a broken
// config.lua makes the mod's require/dofile fail and the mod silently stops
// working. If the on-disk file already fails to parse, don't block the save:
// the file may use syntax luaparse doesn't know, and refusing would lock the
// user out of editing it. Non-.lua files are never validated.
export function assertLuaConfigSaveable(filePath: string, relativePath: string, content: unknown): void {
  if (!/\.lua$/i.test(relativePath)) return
  const newError = getLuaSyntaxError(content)
  if (!newError) return
  if (fs.existsSync(filePath) && getLuaSyntaxError(fs.readFileSync(filePath, 'utf-8'))) return
  throw new Error(`Lua syntax error in ${relativePath}: ${newError}`)
}
