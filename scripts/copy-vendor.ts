// tsc neither compiles the vendored JavaScript nor copies hand-written .d.ts files, so copy them into dist with the
// same relative paths. The license files go along, jspack's BSD license has to stay with its source.
import { Glob } from 'bun'
import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const root = join(import.meta.dir, '..')
const src = join(root, 'src')
const dist = join(root, 'dist')

const patterns = ['vendor/**/*.js', 'vendor/**/*.d.ts', 'vendor/**/LICENSE', 'vendorTypes.d.ts']
const files = new Set<string>()
for (const pattern of patterns) {
  for await (const file of new Glob(pattern).scan({ cwd: src })) {
    files.add(file)
  }
}

for (const file of [...files].sort()) {
  const target = join(dist, file)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(join(src, file), target)
}
console.log(`Copied ${files.size} vendored files into dist`)
