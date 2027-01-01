// Bundle the client (src/client/index.js, plus dsh-update-kit) into lib/client.js with dsh's
// window.__ModuleLoader__ wrapper. Run: node scripts/build.mjs
import { build } from 'esbuild'
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const lib = join(root, 'lib')
const { name } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

await mkdir(lib, { recursive: true })
const tmp = join(lib, 'client.cjs.tmp')
await build({
  entryPoints: [join(root, 'src/client/index.js')],
  outfile: tmp,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2019',
  // react and @deepseek-ai/* come from dsh's module table at runtime.
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client', '@deepseek-ai/*'],
  logLevel: 'silent',
})

const body = await readFile(tmp, 'utf8')
await writeFile(join(lib, 'client.js'),
  `// ${name} client bundle (esbuild CJS + __ModuleLoader__ wrapper). Generated from src/client: do not edit.\n` +
  `window.__ModuleLoader__.load({id:"${name}",factory:Pt=>{\n` +
  `var module={exports:{}},exports=module.exports,require=Pt;\n` +
  body + `\nreturn module.exports;\n}});\n`)
await unlink(tmp)
console.log('built lib/client.js for', name)
