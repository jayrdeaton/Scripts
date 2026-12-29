import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { Color, log, Program } from 'termkit'

import { STARTER_KEYS, STARTERS } from '../../lib/starters.mjs'

function exec(cmd, opts = {}) {
  console.log(Color.faint(`$ ${cmd}`))
  execSync(cmd, { stdio: 'inherit', ...opts })
}

const uncommitted = (cwd) => execSync('git status --porcelain', { cwd }).toString().trim()

function updateStarter({ name, repo, dir }) {
  if (existsSync(dir)) {
    log.info(`${name} found, pulling latest...`)
    exec('git pull', { cwd: dir })
  } else {
    log.info(`Cloning ${name}...`)
    exec(`git clone ${repo} "${dir}"`)
  }

  log.info('Updating dependencies...')
  exec('jrd npm update', { cwd: dir })

  if (!uncommitted(dir)) {
    log.succeed(`${name}: nothing to commit, already up to date.`)
    return
  }

  log.info('Running lint fix...')
  exec('npm run fix', { cwd: dir })

  log.info('Running lint, tests and type check...')
  exec('npm run verify', { cwd: dir })

  log.info('Committing and pushing...')
  exec('git add -A', { cwd: dir })
  exec('git commit -m "Update dependencies"', { cwd: dir })
  exec('git push', { cwd: dir })

  log.succeed(`${name} updated.`)
}

export const command = Program.command('update-boilerplate')
  .description('Update the Expo starters: clones if absent, updates deps, commits, and pushes')
  .option('s', 'starter', `<starter:${STARTER_KEYS.join('|')}>`, 'Only this starter (default: both)')
  .action(async (options) => {
    const starters = options.starter ? [STARTERS[options.starter]] : Object.values(STARTERS)

    // Each is Jay's real, actively-edited checkout, not an isolated pull cache - the final step stages
    // and pushes EVERYTHING (`git add -A`), so any pre-existing uncommitted work would get silently
    // swept into an automated "Update dependencies" commit and pushed. Failing fast on a dirty tree,
    // before touching any of them, keeps that diff scoped to only what this command itself produces
    // (the dependency bump + any lint-fix it makes).
    for (const { dir } of starters) {
      if (existsSync(dir) && uncommitted(dir)) {
        log.fail(`${dir} has uncommitted changes: commit or stash them first, then re-run.`)
        process.exit(1)
      }
    }

    for (const starter of starters) updateStarter(starter)
  })
