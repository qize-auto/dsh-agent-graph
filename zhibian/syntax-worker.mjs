// Separate process, accepting only strings on stdin. Grammars come from this installation.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Parser, Language } = require('@vscode/tree-sitter-wasm')
const base = path.dirname(require.resolve('@vscode/tree-sitter-wasm'))
const supported = new Set(['go', 'java', 'rust', 'cpp', 'c-sharp', 'ruby', 'php', 'bash', 'powershell'])
const parsers = new Map()
await Parser.init()
async function getParser(language) {
  if (!supported.has(language)) throw Error('unsupported')
  if (!parsers.has(language)) {
    const p = new Parser()
    const wasm = path.join(base, 'tree-sitter-' + language + '.wasm')
    p.setLanguage(await Language.load(wasm))
    parsers.set(language, p)
  }
  return parsers.get(language)
}
function describe(tree, language) {
  const root = tree.rootNode
  const record = { names: [], imports: [], types: [], packages: [], language, syntax: root.hasError }
  const stack = [root]
  let budget = 250000
  const declarations = new Set([
    'function_declaration',
    'method_declaration',
    'type_spec',
    'function_item',
    'struct_item',
    'class_declaration',
    'interface_declaration',
    'enum_declaration',
    'record_declaration',
    'struct_declaration',
    'class',
    'module',
    'method',
    'trait_item',
    'function_definition',
    'function_statement',
    'class_specifier',
  ])
  while (stack.length) {
    if (--budget < 0) return { ...record, partial: true }
    const node = stack.pop()
    const kind = node.type
    if (kind.includes('comment')) continue
    const field = (name) => node.childForFieldName(name)?.text
    const ref = (type, target) => {
      if (target && target.length < 1024)
        record.imports.push({ type, target, line: node.startPosition.row + 1 })
    }
    if (declarations.has(kind)) {
      const name =
        field('name') ||
        node.childForFieldName('declarator')?.childForFieldName('declarator')?.text ||
        node.namedChildren.find((x) => x.type === 'function_name')?.text
      if (name && name.length <= 150)
        record.names.push([node.startPosition.row + 1, name, kind, node.endPosition.row + 1])
    }
    if (language === 'go') {
      if (kind === 'import_spec') ref('go', field('path')?.slice(1, -1))
      if (kind === 'package_clause') record.packages.push(node.namedChild(0)?.text)
    } else if (language === 'java') {
      if (kind === 'package_declaration') record.packages.push(node.namedChild(0)?.text)
      if (kind === 'import_declaration')
        ref(node.text.includes('*') ? 'java_wildcard' : 'java', node.namedChild(0)?.text)
    } else if (language === 'c-sharp') {
      if (kind === 'namespace_declaration' || kind === 'file_scoped_namespace_declaration')
        record.packages.push(field('name'))
      if (kind === 'using_directive') ref('namespace', node.namedChild(0)?.text)
      if (kind === 'identifier' && /^[A-Z]/.test(node.text)) record.types.push(node.text)
    } else if (language === 'cpp' && kind === 'preproc_include') {
      const value = field('path')
      if (value?.startsWith('"')) ref('include', value.slice(1, -1))
      else if (value && !value.startsWith('<')) ref('dynamic', value)
    } else if (language === 'rust') {
      if (kind === 'mod_item' && !node.childForFieldName('body')) ref('mod', field('name'))
      if (kind === 'use_declaration') {
        const name = field('argument')
        if (name && /^(crate|super|self)::/.test(name)) ref('use', name)
      }
    } else if (language === 'ruby' && kind === 'call' && field('method') === 'require_relative') {
      const literal = node.childForFieldName('arguments')?.namedChild(0)
      if (literal?.type === 'string' && !literal.text.includes('#{')) ref('relative', literal.text.slice(1, -1))
      else ref('dynamic', 'require_relative')
    } else if (language === 'php' && /^(require|include)(_once)?_expression$/.test(kind)) {
      const match = /^(?:include|require)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*['"]\/([^'"]+)['"]\s*\)?$/i.exec(
        node.text
      )
      if (match && !match[1].includes('$')) ref('relative', match[1])
      else ref('dynamic', kind)
    } else if (language === 'bash' && kind === 'command' && ['.', 'source'].includes(field('name'))) {
      const file = field('argument')?.replace(/^['"]|['"]$/g, '')
      if (file && !file.includes('$')) ref('shell', file)
      else ref('dynamic', 'source')
    } else if (language === 'powershell' && kind === 'command' && /^\s*\.\s/.test(node.text)) {
      const match = /^\s*\.\s+["']?\$PSScriptRoot[\\/]([^'"\r\n$]+)["']?/i.exec(node.text)
      if (match) ref('relative', match[1].replaceAll('\\', '/'))
      else ref('dynamic', 'dot-source')
    }
    const children = node.namedChildren
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
  }
  record.types = [...new Set(record.types)]
  return record
}
const batch = JSON.parse(fs.readFileSync(0, 'utf8'))
const results = []
for (const [language, text] of batch) {
  let tree
  try {
    const parser = await getParser(language)
    tree = parser.parse(text)
    results.push(describe(tree, language))
  } catch {
    results.push({ language, error: 'parser_unavailable' })
  } finally {
    tree?.delete()
  }
}
for (const parser of parsers.values()) parser.delete()
process.stdout.write(JSON.stringify(results))
