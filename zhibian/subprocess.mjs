import { posix } from 'node:path'
import ts from 'typescript'

// Ask TypeScript for lexical bindings only. No module resolution, disk reads or evaluation.
function bindings(source) {
  const program = ts.createProgram([source.fileName], {
    allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest,
  }, {
    getSourceFile: name => name === source.fileName ? source : undefined,
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '',
    getCanonicalFileName: name => name,
    getNewLine: () => '\n',
    useCaseSensitiveFileNames: () => true,
    fileExists: () => false,
    readFile: () => undefined,
    writeFile() {},
  })
  const checker = program.getTypeChecker()
  return n => {
    const symbol = ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent)
      : checker.getSymbolAtLocation(n)
    if (!symbol?.declarations?.length) return undefined
    return symbol.declarations.length === 1 ? symbol.declarations[0] : null
  }
}

const literal = n => n && ts.isStringLiteralLike(n) ? n.text : undefined
const constant = d => d && ts.isVariableDeclaration(d) && (d.parent.flags & ts.NodeFlags.Const)
const builtin = spec => /^(?:node:)?(?:child_process|url|path|process)$/.test(spec)
  ? spec.replace(/^node:/, '') : undefined
const methods = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork'])
const switches = new Set(['--no-warnings', '--enable-source-maps', '--trace-warnings', '--no-deprecation'])
const safePart = value => value && !/^[/\\]/.test(value) && !/[\\:\0?#%]/.test(value)

// Bind only Node's own APIs. A local function named spawn is not evidence of a launch.
export function subprocessResolver(source) {
  if (!source.text.includes('child_process')) return () => undefined
  let declaration
  const dir = posix.dirname(source.fileName)
  function resolve(n, depth = 0) {
    if (!n || depth >= 16) return
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isAwaitExpression(n))
      return resolve(n.expression, depth + 1)
    if (!ts.isIdentifier(n)) return n
    const d = declaration(n)
    if (constant(d)) return resolve(d.initializer, depth + 1)
    return n
  }
  function api(n, depth = 0) {
    if (depth >= 16) return
    n = resolve(n)
    if (!n) return
    if (ts.isPropertyAccessExpression(n)) {
      const owner = api(n.expression, depth + 1)
      if (owner) return owner + '.' + n.name.text
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === 'require' && declaration(callee) === undefined))
        return builtin(literal(n.arguments[0]))
    }
    if (!ts.isIdentifier(n)) return
    const d = declaration(n)
    if (d === undefined && ['URL', 'process', '__dirname'].includes(n.text)) return n.text
    if (!d) return
    if (ts.isImportClause(d) && !d.isTypeOnly) return builtin(literal(d.parent.moduleSpecifier))
    if (ts.isNamespaceImport(d) && !d.parent.isTypeOnly) return builtin(literal(d.parent.parent.moduleSpecifier))
    if (ts.isImportSpecifier(d) && !d.isTypeOnly && !d.parent.parent.isTypeOnly) {
      const spec = builtin(literal(d.parent.parent.parent.moduleSpecifier))
      return spec + '.' + (d.propertyName || d.name).text
    }
    if (ts.isBindingElement(d) && !d.initializer && !d.dotDotDotToken && constant(d.parent.parent)) {
      const init = resolve(d.parent.parent.initializer)
      if (init && ts.isCallExpression(init)) return api(init, depth + 1) + '.' + (d.propertyName || d.name).text
    }
  }
  function urlPath(n) {
    n = resolve(n)
    if (!n || !ts.isNewExpression(n) || !['URL', 'url.URL'].includes(api(n.expression))) return
    const [spec, base] = n.arguments || []
    const rel = literal(resolve(spec))
    if (safePart(rel) && base?.getText(source) === 'import.meta.url') return posix.join(dir, rel)
  }
  function anchored(n, depth = 0) {
    n = resolve(n)
    if (!n || depth >= 12) return
    if (n.getText(source) === 'import.meta.dirname' || api(n) === '__dirname') return dir
    if (!ts.isCallExpression(n)) return
    const fn = api(n.expression)
    const [first, ...rest] = n.arguments
    if (fn === 'url.fileURLToPath') return urlPath(first)
    if (fn !== 'path.join' && fn !== 'path.resolve') return
    const base = anchored(first, depth + 1)
    const parts = rest.map(arg => literal(resolve(arg)))
    if (base && parts.every(safePart)) return posix.join(base, ...parts)
  }

  return call => {
    const callee = call.expression
    if (!ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) return
    declaration ??= bindings(source)
    const fn = api(callee)
    if (!fn?.startsWith('child_process.')) return
    const method = fn.slice('child_process.'.length)
    if (!methods.has(method)) return
    const [command, args, config] = call.arguments
    const fork = method === 'fork'
    if (!fork && api(command) !== 'process.execPath' && !['node', 'node.exe'].includes(literal(resolve(command)))) return
    const unknown = { method }
    let script = command
    if (!fork) {
      if (!args || !ts.isArrayLiteralExpression(args)) return unknown
      let index = 0
      while (switches.has(literal(resolve(args.elements[index])))) index++
      if (literal(resolve(args.elements[index])) === '--') index++
      script = args.elements[index]
      if (literal(resolve(script))?.startsWith('-')) return unknown
    }
    const opts = fork && args && !ts.isArrayLiteralExpression(args) ? args : config
    let cwd
    if (opts && !ts.isFunctionLike(opts)) {
      if (!ts.isObjectLiteralExpression(opts)) return unknown
      for (const prop of opts.properties) {
        if (!prop.name || ts.isComputedPropertyName(prop.name)) return unknown
        const key = prop.name.text
        const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer
        if (key === 'shell' && value?.kind !== ts.SyntaxKind.FalseKeyword) return unknown
        if (key === 'execPath' && fork && api(value) !== 'process.execPath') return unknown
        if (key === 'cwd') cwd = anchored(value) || urlPath(value)
      }
    }
    const rel = literal(resolve(script))
    const target = (cwd && safePart(rel) && posix.join(cwd, rel)) || anchored(script) || (fork && urlPath(script))
    if (!target || target.startsWith('../') || !/\.[cm]?[jt]s$/i.test(target)) return unknown
    return { method, target }
  }
}
