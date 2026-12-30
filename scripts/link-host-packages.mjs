/**
 * Link the three Host packages the plugin imports into a local node_modules
 * so `node --test` can load index.js without a profile or a network install.
 *
 * The links are development-only: they point at the running DSH installation
 * and are never packaged (package.json "files" does not include node_modules).
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packages = ['dsh-tools', 'dsh-typert-protocol', 'dsh-llm']

/** Find the directory containing node_modules/@deepseek-ai/<name>. */
function findScopedDir() {
  const envDir = process.env.DSH_INSTALL_DIR
  const candidates = []
  if (envDir) {
    // DSH_INSTALL_DIR usually points at .../node_modules/@deepseek-ai/dsh
    candidates.push(join(envDir, '..'))
  }
  if (process.env.DSH_SERVER_DIR) candidates.push(join(process.env.DSH_SERVER_DIR, 'node_modules', '@deepseek-ai'))
  candidates.push(join(process.env.DSH_HOME ?? '', '..', 'server', '0.4.0-rc.1', 'node_modules', '@deepseek-ai'))
  candidates.push('/vol1/@appdata/Harness/server/0.4.0-rc.1/node_modules/@deepseek-ai')
  return candidates.find((dir) => dir && existsSync(join(dir, 'dsh-tools')))
}

const scopedDir = findScopedDir()
if (!scopedDir) {
  console.error('link-host-packages: cannot find DSH packages; set DSH_INSTALL_DIR.')
  process.exit(1)
}

const scopeDir = join(root, 'node_modules', '@deepseek-ai')
mkdirSync(scopeDir, { recursive: true })
for (const pkg of packages) {
  const link = join(scopeDir, pkg)
  if (existsSync(link)) continue
  // Remove broken links from earlier runs before creating a fresh one.
  try { rmSync(link, { force: true }) } catch {}
  symlinkSync(join(scopedDir, pkg), link, 'dir')
}

const versions = packages.map((pkg) => {
  const manifest = JSON.parse(readFileSync(join(scopedDir, pkg, 'package.json'), 'utf8'))
  return `${pkg}@${manifest.version}`
})
writeFileSync(join(root, 'node_modules', '.group-chat-host-links'), versions.join(',') + '\n')
console.log(`link-host-packages: linked ${versions.join(', ')}`)
