import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'

import { Color, log, Program } from 'termkit'

import { DEFAULT_STARTER, STARTER_KEYS, STARTERS } from '../../lib/starters.mjs'

const DEV_DIR = join(homedir(), 'Developer')

const FIRST_VERSION = '0.1.0'

function exec(cmd, opts = {}) {
  console.log(Color.faint(`$ ${cmd}`))
  execSync(cmd, { stdio: 'inherit', ...opts })
}

function parseWords(name) {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[\s\-_]+/)
    .filter(Boolean)
}

function editJson(path, edit) {
  if (!existsSync(path)) return
  const json = JSON.parse(readFileSync(path, 'utf8'))
  edit(json)
  writeFileSync(path, JSON.stringify(json, null, 2) + '\n')
}

const SOURCE_TYPES = new Set(['.ts', '.tsx', '.js', '.cjs', '.mjs', '.json'])

// The starter's own name, in every form the source writes it (a title, a store key prefix, a URL path), becomes
// the new project's. Its docs are left alone: they describe the starter, and are the new project's to rewrite.
function renameInSource(path, renames) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name)
    if (entry.isDirectory()) {
      renameInSource(full, renames)
    } else if (SOURCE_TYPES.has(extname(entry.name))) {
      const before = readFileSync(full, 'utf8')
      const after = renames.reduce((text, [from, to]) => text.replaceAll(from, to), before)
      if (after !== before) writeFileSync(full, after)
    }
  }
}

export const command = Program.command('new')
  .description('Bootstrap a new Expo project from a starter')
  .option('n', 'name', '<name>', 'Project name')
  .option('s', 'starter', `<starter:${STARTER_KEYS.join('|')}>`, `Starter to copy: rific for an app, tastic for a game (default: ${DEFAULT_STARTER})`)
  .action(async (options) => {
    const starter = STARTERS[options.starter ?? DEFAULT_STARTER]
    const words = parseWords(options.name)
    const capitalized = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    const displayName = capitalized.join(' ')
    const slug = words.map((w) => w.toLowerCase()).join('-')
    const pascal = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join('')
    const lower = words.map((w) => w.toLowerCase()).join('')
    const dirName = capitalized.join('-')
    const targetDir = join(DEV_DIR, dirName)

    if (existsSync(targetDir)) {
      log.fail(`Directory already exists: ${targetDir}`)
      process.exit(1)
    }

    if (existsSync(starter.dir)) {
      log.info(`Pulling latest ${starter.name}...`)
      exec('git pull', { cwd: starter.dir })
    } else {
      log.info(`Cloning ${starter.name}...`)
      exec(`git clone ${starter.repo} "${starter.dir}"`)
    }

    log.info(`Creating ${displayName}...`)
    // git archive exports exactly the tracked, committed tree at HEAD - node_modules, .expo, dist,
    // coverage, ios/android build output, and any other .gitignore'd cruft are never in it, so this
    // needs no manual exclude list (and can't drift out of sync with the starter's .gitignore the
    // way a hand-maintained filter would). Also means an uncommitted local edit in the starter
    // never leaks into a new project - only committed state does.
    mkdirSync(targetDir, { recursive: true })
    exec(`git archive HEAD | tar -x -C "${targetDir}"`, { cwd: starter.dir })

    const [scope] = starter.name.split('-')
    renameInSource(join(targetDir, 'src'), [
      [`${scope} Starter`, displayName],
      [`${scope}Starter`, pascal],
      [`${scope}-Starter`, dirName],
      [`${scope.toLowerCase()}-starter`, slug],
      [`${scope.toLowerCase()}starter`, lower]
    ])

    editJson(join(targetDir, 'package.json'), (pkg) => {
      pkg.name = slug
      pkg.version = FIRST_VERSION
      pkg.description = `${displayName} app`
    })

    editJson(join(targetDir, 'package-lock.json'), (lock) => {
      lock.name = slug
      lock.version = FIRST_VERSION
      const root = lock.packages?.['']
      if (root) Object.assign(root, { name: slug, version: FIRST_VERSION })
    })

    editJson(join(targetDir, 'app.json'), ({ expo }) => {
      expo.name = displayName
      expo.slug = slug
      expo.version = FIRST_VERSION
      expo.scheme = lower
      expo.description = `${displayName} app`
      expo.ios.bundleIdentifier = `com.infinitetoken.${pascal}`
      expo.android.package = `com.infinitetoken.${lower}`
      // The starter's own EAS project: left in, a new app would build into it and take its OTA updates
      delete expo.extra?.eas
      delete expo.updates?.url
    })

    editJson(join(targetDir, 'eas.json'), (eas) => {
      const ios = eas.submit?.production?.ios
      if (ios?.appName) ios.appName = displayName
    })

    editJson(join(targetDir, '.claude', 'launch.json'), (launch) => {
      for (const configuration of launch.configurations ?? []) configuration.name = configuration.name.replace(`${scope.toLowerCase()}-starter`, slug)
    })

    exec('git init', { cwd: targetDir })
    exec('git add -A', { cwd: targetDir })
    exec('git commit -m "Initial commit"', { cwd: targetDir })

    log.succeed(`${displayName} created at ${targetDir}`)
    log.info('It has no EAS project yet: run eas init, then eas update:configure')
  })
