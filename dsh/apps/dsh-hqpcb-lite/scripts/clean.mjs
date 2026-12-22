import { rmSync } from 'node:fs'

// Only generated app directories. Resolve from this file, never from the caller's cwd.
for (const dir of ['runtime', 'lib']) {
  rmSync(new URL('../' + dir + '/', import.meta.url), { recursive: true, force: true })
}
