import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** Absolute paths of every `.js` file under `dir`, recursively. */
function jsFilesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsFilesUnder(path)
    return entry.name.endsWith('.js') ? [path] : []
  })
}

/** The plugin's server-side source files: the entry point plus everything under src/ except the browser client. */
export function pluginSourceFiles() {
  const clientDir = join(REPO_ROOT, 'src', 'client')
  const srcFiles = jsFilesUnder(join(REPO_ROOT, 'src')).filter(file => !file.startsWith(clientDir))
  return [join(REPO_ROOT, 'index.js'), ...srcFiles]
}

/** All plugin source text in one string, for tests that assert a snippet exists somewhere in the plugin. */
export function readPluginSource() {
  return pluginSourceFiles().map(file => readFileSync(file, 'utf8')).join('\n')
}
