import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { Color, confirm, log, Program } from 'termkit'

const WORKFLOW = 'publish.yml'
const RETRY = 'Run this again to pick up from here: it skips what is already done.'

const fail = (message) => {
  log.fail(message)
  process.exit(1)
}

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

// owner/repo from git@github.com:owner/repo.git, ssh://git@github.com/owner/repo.git or https://github.com/owner/repo(.git)
function githubRepo(url) {
  return url?.match(/^(?:(?:https?|ssh|git):\/\/)?(?:[^@/]+@)?github\.com(?::\d+\/|[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/i)?.[1] ?? null
}

// Runs npm without a terminal, so it reports what it needs instead of asking for it.
function npmQuiet(args) {
  const { status, stdout, stderr, error } = spawnSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (error) fail(`Couldn't run npm: ${error.message}`)
  return { ok: status === 0, stdout, stderr, code: stderr.match(/npm error code (\S+)/)?.[1] }
}

// Runs npm in the terminal, for its own prompts, and returns whether it succeeded.
function npmAttached(args) {
  console.log(Color.faint(`$ npm ${args.join(' ')}`))
  const { status, error } = spawnSync('npm', args, { stdio: 'inherit' })
  if (error) fail(`Couldn't run npm: ${error.message}`)
  return status === 0
}

// Shows what an npm --dry-run prints and returns it too. Nothing is asked on one, so it needs no terminal.
function npmDryRun(args) {
  console.log(Color.faint(`$ npm ${args.join(' ')}`))
  const { ok, stdout, stderr } = npmQuiet(args)
  const output = `${stdout}${stderr}`
  console.log(output.trim())
  return { ok, stdout: output }
}

// Runs npm in the terminal and returns what it printed too. npm only asks for a two-factor code when its
// input and output are both a terminal, so its output can't be piped: macOS's script gives it one and
// records it.
function npmRecorded(args) {
  const dir = mkdtempSync(join(tmpdir(), 'jrd-npm-init-'))
  try {
    const file = join(dir, 'output')
    console.log(Color.faint(`$ npm ${args.join(' ')}`))
    const { status, error } = spawnSync('script', ['-q', file, 'npm', ...args], { stdio: 'inherit' })
    if (error) fail(`Couldn't run script: ${error.message}`)
    return { ok: status === 0, stdout: existsSync(file) ? readFileSync(file, 'utf8') : '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The configurations in npm trust list's output, each a run of "key: value" lines that starts with its
// type. An empty list is npm saying there are none; null is output that says neither. Read as text and
// not --json, which leaves out the sign-in address and prints nothing at all when there are none.
function parseTrusts(output) {
  const trusts = []
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const [, key, value] = line.match(/^(\w+): (.+)$/) ?? []
    if (key === 'type') trusts.push({ type: value.trim() })
    else if (key && trusts.length) trusts.at(-1)[key] = value.trim()
  }
  if (trusts.length) return trusts
  return /No trust configurations found/.test(output) ? [] : null
}

// What the package trusts now, or undefined on a dry run that would have to sign in or ask for a two-factor code.
function currentTrusts(name, dryRun) {
  const args = ['trust', 'list', name]
  let result = npmQuiet(args)

  if (dryRun && ['EOTP', 'ENEEDAUTH', 'E401'].includes(result.code)) return undefined

  if (result.code === 'EOTP') {
    log.info('npm needs a two-factor code to read what the package trusts. Its page can skip the code for the next 5 minutes, which covers the next step too.')
    result = npmRecorded(args)
    if (!result.ok) fail(`Couldn't read what ${name} trusts, so its trust wasn't set up. ${RETRY}`)
  }

  if (!result.ok) {
    console.error(result.stderr.trim())
    fail(`Couldn't read what ${name} trusts, so its trust wasn't set up. ${RETRY}`)
  }

  const trusts = parseTrusts(result.stdout)
  if (!trusts) {
    if (result.stdout.trim()) console.error(result.stdout.trim())
    fail(`Couldn't make sense of what npm says ${name} trusts, so its trust wasn't set up. ${RETRY}`)
  }
  return trusts
}

// An environment is part of what npm matches, and a stage-only trust can't publish, so neither counts.
const isWanted = (trust, repo) => trust.type === 'github' && trust.repository?.toLowerCase() === repo.toLowerCase() && trust.file === WORKFLOW && !trust.environment && Boolean(trust.permissions?.split(', ').includes('publish'))

// Signs in when npm doesn't know who this is. Returns the username, or null on a dry run that isn't signed in.
function signIn(dryRun) {
  let whoami = npmQuiet(['whoami'])
  if (!whoami.ok && whoami.code !== 'ENEEDAUTH' && whoami.code !== 'E401') {
    console.error(whoami.stderr.trim())
    fail("Couldn't check whether you're signed in to npm.")
  }
  if (!whoami.ok) {
    if (dryRun) {
      log.info('Not signed in to npm. Without --dry-run, this runs npm login first.')
      return null
    }
    npmAttached(['login'])
    whoami = npmQuiet(['whoami'])
    if (!whoami.ok) fail('Still not signed in to npm, so nothing was published or set up.')
  }
  return whoami.stdout.trim()
}

// Asks the registry's dist-tags, not npm view: for a while after a first publish, the address npm view
// reads still answers 404 when the package is already there.
function isPublished(name) {
  const tags = npmQuiet(['dist-tag', 'ls', name])
  if (tags.ok) return true
  if (tags.code === 'E404') return false
  console.error(tags.stderr.trim())
  return fail(`Couldn't check whether ${name} is on npm.`)
}

// What npm publish would use: publishConfig, then npm's own setting, then its default for the name.
function publishAccess({ name, publishConfig }) {
  const setting = npmQuiet(['config', 'get', 'access']).stdout.trim()
  return publishConfig?.access ?? (['public', 'restricted'].includes(setting) ? setting : name.startsWith('@') ? 'restricted' : 'public')
}

// Publishes the first version once confirmed. Returns whether to carry on to the trust.
async function publish(pkg, username, dryRun) {
  const { name, version } = pkg
  const changes = git('status', '--porcelain')
  if (changes === null) fail("Couldn't read the git status here.")
  if (changes) fail('Working directory is not clean. Commit or stash changes before the first publish.')

  const access = publishAccess(pkg)
  console.log(`\n  ${Color.bold(name)} ${version}`)
  console.log(`  access: ${access === 'public' ? access : Color.yellow(`${access} (not visible to everyone)`)}`)
  if (username) console.log(`  as:     ${username}`)
  console.log()

  if (!dryRun && !(await confirm(`Publish ${name} ${version} to npm?`, { default: false }))) {
    log.info('Nothing was published or set up.')
    return false
  }

  const { ok, stdout } = dryRun ? npmDryRun(['publish', '--dry-run']) : npmRecorded(['publish'])
  // A new package npm is holding for review: the registry says it isn't there, but the version is taken
  if (!ok && /cannot publish over the previously published version/i.test(stripVTControlCharacters(stdout))) {
    log.info(`npm already has ${name} ${version}: it was published before and isn't showing yet, which happens while npm reviews a new package. Carrying on to trust.`)
    return true
  }
  if (!ok) fail(dryRun ? 'npm refused the dry run of the publish. Its message is above.' : `npm didn't publish ${name}. Its message is above.`)
  if (!dryRun) log.succeed(`Published ${name} ${version}.`)
  return true
}

export const command = Program.command('init')
  .description('Set up a new package on npm: sign in, publish its first version, and trust its GitHub workflow')
  .option('d', 'dry-run', null, 'Check everything and show what npm would do, but sign in, publish and change nothing')
  .action(async (options) => {
    const dryRun = Boolean(options['dry-run'])
    const cwd = process.cwd()

    let pkg
    try {
      pkg = JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8'))
    } catch {
      fail('No readable package.json in the current directory.')
    }
    const { name, version } = pkg
    if (!name || !version) fail(`package.json has no ${name ? 'version' : 'name'}.`)
    if (pkg.private) fail(`${name} is private in package.json, so it can't be published to npm.`)

    const remote = git('remote', 'get-url', 'origin')
    if (!remote) fail('No git remote named origin here, so there is no GitHub repo to trust.')
    const repo = githubRepo(remote)
    if (!repo) fail("The origin remote isn't a GitHub repo, so there is nothing for npm to trust.")

    // GitHub only runs workflows from the top of the repo
    if (!existsSync(join(git('rev-parse', '--show-toplevel') ?? cwd, '.github', 'workflows', WORKFLOW))) {
      fail(`No .github/workflows/${WORKFLOW} in this repo. Add the publish workflow first.`)
    }

    // Found now and not after the publish
    if (/Unknown command/.test(Object.values(npmQuiet(['trust', '--help'])).join('\n'))) {
      fail('This npm has no `npm trust` command. Run `npm install -g npm@latest`, then try again.')
    }
    if (!dryRun && !(process.stdin.isTTY && process.stdout.isTTY)) fail('npm asks questions along the way. Run this in a terminal, or use --dry-run.')

    const username = signIn(dryRun)

    const published = isPublished(name)
    if (published) log.info(`${name} is already on npm, so there is nothing to publish.`)
    else if (!(await publish(pkg, username, dryRun))) return

    const trusts = currentTrusts(name, dryRun)
    if (trusts?.some((trust) => isWanted(trust, repo))) {
      log.succeed(`${name} already trusts ${WORKFLOW} in ${repo}. All set.`)
      return
    }
    // npm holds one configuration per package and refuses a second
    if (trusts?.length) {
      log.fail(`${name} already trusts something else, and npm allows one per package:`)
      for (const { id, ...rest } of trusts) {
        const details = Object.entries(rest).map(([key, value]) => `${key}: ${value}`)
        console.error(`  ${details.join(', ')}`)
        if (id) console.error(`  To replace it, run ${Color.cyan(`npm trust revoke ${name} --id ${id}`)}, then this again.`)
      }
      process.exit(1)
    }

    const args = ['trust', 'github', name, '--file', WORKFLOW, '--repo', repo, '--allow-publish']
    if (dryRun) {
      if (!npmDryRun([...args, '--dry-run']).ok) fail('npm refused the dry run of the trust. Its message is above.')
      log.info(`Dry run: nothing was changed.${trusts ? '' : ` What ${name} trusts now wasn't checked, since npm needs you signed in with a two-factor code for that.`}`)
      return
    }
    if (!npmAttached(args)) fail(`npm didn't confirm the trust for ${name}. Its message is above. ${RETRY}`)
    log.succeed(`${name} now trusts ${WORKFLOW} in ${repo}, which can publish its later versions.`)
  })
