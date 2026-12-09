import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const ignored = new Set(['node_modules', '.git', 'dist', 'coverage', '.next'])
const testPattern = /\.(test|spec)\.[cm]?[jt]sx?$/

function collectTests(directory) {
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignored.has(entry.name)) found.push(...collectTests(join(directory, entry.name)))
    } else if (entry.isFile() && testPattern.test(entry.name)) {
      found.push(join(directory, entry.name))
    }
  }
  return found
}

const files = collectTests(root)
  .sort((a, b) => statSync(b).size - statSync(a).size)

if (files.length === 0) {
  console.error('No Vitest test files found.')
  process.exit(1)
}

const shardCount = Math.min(16, files.length)
const shards = Array.from({ length: shardCount }, () => ({ files: [], bytes: 0 }))
for (const file of files) {
  const target = shards.reduce((best, shard, index, all) =>
    shard.bytes < all[best].bytes ? index : best, 0)
  shards[target].files.push(relative(root, file))
  shards[target].bytes += statSync(file).size
}

let anyShardFailed = false

for (let index = 0; index < shards.length; index += 1) {
  const shard = shards[index]
  console.log(`\n=== Vitest shard ${index + 1}/${shards.length}: ${shard.files.length} files ===\n`)
  const result = spawnSync(
    process.execPath,
    [
      '--max-old-space-size=2048',
      resolve('node_modules/vitest/vitest.mjs'),
      'run',
      '--pool=forks',
      '--poolOptions.forks.maxForks=1',
      ...shard.files,
    ],
    {
      cwd: root,
      // Vitest forks inherit NODE_OPTIONS; setting it here caps worker heaps too.
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--max-old-space-size=2048']
          .filter(Boolean)
          .join(' '),
      },
      stdio: 'inherit',
    },
  )
  if (result.error) {
    console.error(result.error)
    process.exit(1)
  }
  if (result.status !== 0) anyShardFailed = true
}

if (anyShardFailed) {
  console.error(`\nOne or more of ${shards.length} Vitest shards failed. All shards were still executed.\n`)
  process.exit(1)
}

console.log(`\nAll ${files.length} Vitest files passed in ${shards.length} isolated shards.\n`)
