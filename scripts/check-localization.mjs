import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const localeRoot = join(root, 'src/locales')
let failures = 0
let warnings = 0
let translationKeys = 0
function fail(message) { console.error(message); failures++ }
function flatten(value, prefix = '', result = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (typeof value !== 'string' || !value.trim()) fail(`Empty or invalid translation: ${prefix}`)
    result[prefix] = value
  } else {
    if (!Object.keys(value).length) fail(`Empty translation object: ${prefix}`)
    for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, result)
  }
  return result
}
const englishFiles = (await readdir(join(localeRoot, 'en'))).filter((name) => name.endsWith('.json')).sort()
const myanmarFiles = (await readdir(join(localeRoot, 'my'))).filter((name) => name.endsWith('.json')).sort()
for (const name of new Set([...englishFiles, ...myanmarFiles])) {
  if (!englishFiles.includes(name) || !myanmarFiles.includes(name)) { fail(`Missing namespace: ${name}`); continue }
  const en = flatten(JSON.parse(await readFile(join(localeRoot, 'en', name), 'utf8')))
  const my = flatten(JSON.parse(await readFile(join(localeRoot, 'my', name), 'utf8')))
  translationKeys += Object.keys(en).length
  for (const key of new Set([...Object.keys(en), ...Object.keys(my)])) {
    if (!(key in en) || !(key in my)) fail(`Translation key mismatch: ${name}:${key}`)
    const tokens = (text) => [...text.matchAll(/{{\s*([^}]+?)\s*}}/g)].map((match) => match[1]).sort().join(',')
    if (key in en && key in my && typeof en[key] === 'string' && typeof my[key] === 'string' && tokens(en[key]) !== tokens(my[key])) fail(`Interpolation mismatch: ${name}:${key}`)
  }
}

// Exact non-translatable UI values only; never allow whole files or arbitrary ASCII.
const allowed = new Set(['Cap & Dub', 'Cap &amp; Dub', 'CAPDUB STUDIO', 'David', 'D', 'EN', 'MM', 'AI', 'AI Tools By David', 'MP4', 'MOV', 'MKV', 'WebM', 'H.264', 'H.265', 'AV1', 'AAC', 'SRT', 'VTT', 'GPT-4o', 'Whisper', '+', '−', '-', '—', '/', ':', '×', '!', '…', '•••', '↗', '↶', '←', '→', '✦', '%', '·', '● ● ●', '▤', '▷', '↔', '⚙', '?', '⌂', '○', 'useWelcomeTour requires WelcomeTourProvider'])
const numericEncoding = /^(?:\d+(?:\.\d+)?(?:p|fps|px|%|x|×)?|\d+:\d+(?::\d+)?|\d+\s*[×x]\s*\d+)$/
const labelAttributes = new Set(['aria-label', 'aria-description', 'alt', 'title', 'placeholder', 'label'])
function human(text) { return text.trim() && !allowed.has(text.trim()) && !numericEncoding.test(text.trim()) }
async function scan(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) { if (entry.name !== 'locales') await scan(path); continue }
    if (!/\.tsx?$/.test(entry.name) || /\.(?:test|spec)\./.test(entry.name)) continue
    const source = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true, entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const emitted = new Set()
    function report(node, message, strict) {
      const key = `${node.pos}:${message}`
      if (emitted.has(key)) return
      emitted.add(key)
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      const description = `${relative(root, path)}:${line}: ${message}`
      if (strict) fail(description)
      else { console.warn(description); warnings++ }
    }
    function visit(node) {
      if (ts.isJsxText(node) && human(node.text.replace(/\s+/g, ' ').trim())) report(node, `Raw JSX text: ${JSON.stringify(node.text.trim())}`, true)
      if (ts.isJsxAttribute(node) && labelAttributes.has(node.name.getText(source)) && node.initializer && ts.isStringLiteral(node.initializer) && human(node.initializer.text)) report(node, `Untranslated ${node.name.getText(source)}: ${JSON.stringify(node.initializer.text)}`, true)
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const value = node.text
        const parent = node.parent
        const translationKey = ts.isCallExpression(parent) && parent.arguments[0] === node && (parent.expression.getText(source) === 't' || parent.expression.getText(source).endsWith('.t'))
        if (!translationKey && human(value) && /[A-Za-z]{2,}(?:[ !?]|\s+[A-Za-z])/.test(value) && !ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent) && !ts.isJsxAttribute(parent)) report(node, `Possible English UI literal: ${JSON.stringify(value)}`, false)
      }
      if (ts.isJsxExpression(node) && node.expression && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression)) && human(node.expression.text)) report(node, `Raw JSX expression: ${JSON.stringify(node.expression.text)}`, true)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}
await scan(join(root, 'src'))
console.log(`Localization: ${englishFiles.length} namespaces, ${translationKeys} EN keys checked against MY, ${failures} errors, ${warnings} English-literal warnings.`)
if (failures) process.exitCode = 1
