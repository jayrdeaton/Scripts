import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { confirm, log, Program } from 'termkit'

import { checkInstalled, checkLockfile, exec, installIfMissing, requireCleanTree, runVerify } from '../../lib/ship.mjs'

const BUMPS = ['major', 'minor', 'patch']

// npm's own settings for the tag and commit npm version would have made (defaults "v" and "%s").
function npmConfig(key, cwd, fallback) {
  try {
    const value = execSync(`npm config get ${key}`, { cwd }).toString().trim()
    return value && value !== 'undefined' ? value : fallback
  } catch {
    return fallback
  }
}

// Where expo.version's value sits in app.json's text, as [start, end) around its quotes: a small scan
// that tracks which key each value belongs to, so another "version" (a plugin option, say) or the
// same number elsewhere can't be mistaken for it. Null when there isn't one.
function expoVersionSpan(source) {
  const stack = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    const top = stack[stack.length - 1]
    if (c === '"') {
      let j = i + 1
      while (source[j] !== '"') j += source[j] === '\\' ? 2 : 1
      if (top?.type === 'object' && top.expectKey) {
        top.key = JSON.parse(source.slice(i, j + 1))
        top.expectKey = false
      } else if (stack.length === 2 && stack[0].key === 'expo' && top.type === 'object' && top.key === 'version') {
        return [i, j + 1]
      }
      i = j
    } else if (c === '{') {
      stack.push({ type: 'object', key: null, expectKey: true })
    } else if (c === '[') {
      stack.push({ type: 'array' })
    } else if (c === '}' || c === ']') {
      stack.pop()
    } else if (c === ',' && top?.type === 'object') {
      top.expectKey = true
    }
  }
  return null
}

// An Expo app's store version (app.json's expo.version) follows the release version, so the git tag,
// the web deploy and the next store build all carry one number. It isn't part of the app's runtime
// fingerprint, so changing it never cuts existing builds off from OTA updates. Only that one value is
// rewritten, so the rest of the file keeps its formatting. Returns whether app.json changed.
function syncAppJsonVersion(cwd, version) {
  const path = join(cwd, 'app.json')
  if (!existsSync(path)) return false

  const source = readFileSync(path, 'utf8')
  const json = JSON.parse(source)
  const current = json.expo?.version
  if (typeof current !== 'string' || current === version) return false

  const span = expoVersionSpan(source)
  const next = span && `${source.slice(0, span[0])}${JSON.stringify(version)}${source.slice(span[1])}`
  // Everything but expo.version must come out exactly as it was.
  json.expo.version = version
  if (!next || JSON.stringify(JSON.parse(next)) !== JSON.stringify(json)) {
    log.fail('Could not update expo.version in app.json; nothing was committed (package.json is bumped, revert it with git checkout).')
    process.exit(1)
  }
  writeFileSync(path, next)
  log.info(`app.json expo.version: ${current} -> ${version}`)
  return true
}

// The tag's web deploy (vercel build) runs vercel.json's buildCommand, which in an Expo app is a web
// export that verify never touches. Null when there's none.
function webBuildCommand(cwd) {
  const path = join(cwd, 'vercel.json')
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8')).buildCommand ?? null
}

// Whether cmd chains step with &&, either itself or, when cmd is a bare `npm run <name>`, in that
// script, so a step one command already runs isn't run twice.
function runsStep(cmd, step, scripts) {
  if (!cmd) return false
  const parts = (c) => c.split('&&').map((part) => part.trim())
  if (parts(cmd).includes(step)) return true
  const script = cmd.match(/^npm run (\S+)$/)?.[1]
  return Boolean(script && scripts[script] && parts(scripts[script]).includes(step))
}

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim()

// termkit's prompts need a terminal on both ends.
const canAsk = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)

// The remote git push --follow-tags pushes to: the branch's own, else origin.
function pushRemote(cwd) {
  try {
    return git(cwd, 'config', '--get', `branch.${git(cwd, 'branch', '--show-current')}.remote`) || 'origin'
  } catch {
    return 'origin'
  }
}

// The major version a bump lands on, as npm version (semver's inc) works it out: a major bump of a
// prerelease of x.0.0 releases x.0.0 itself.
function nextMajor(version, bump) {
  const [major, minor, patch] = version.split(/[.-]/).map(Number)
  if (bump !== 'major') return major
  return version.includes('-') && minor === 0 && patch === 0 ? major : major + 1
}

// A repo that keeps a major alias (a tag named only for a major version, v1, kept on that major's
// newest release so whatever is pinned to it gets every patch and minor: infinitetoken/Workflows'
// reusable workflows, called @v1) has one in its tags. Returns each alias with the commit it's on and
// the object its ref holds (an annotated tag's own), read from the remote when it can be (that's what
// others pin to) and locally otherwise, or null when the repo keeps none. Only a repo with an alias
// among its local tags asks the remote, so no other release waits on it.
function majorAliases(cwd, prefix, remote) {
  const isAlias = (name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))
  const local = new Map()
  for (const line of git(cwd, 'for-each-ref', 'refs/tags', '--format=%(refname:strip=2) %(*objectname) %(objectname)').split('\n')) {
    const [name, peeled, object] = line.split(' ')
    if (name && isAlias(name)) local.set(name, { commit: peeled || object, ref: object })
  }
  if (!local.size) return null

  let lines
  try {
    lines = execFileSync('git', ['ls-remote', '--tags', remote], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
      .toString()
      .split('\n')
  } catch {
    log.warn(`Couldn't list ${remote}'s tags, so the major alias is placed by the local tags.`)
    return local
  }
  const aliases = new Map()
  for (const line of lines) {
    const [sha, ref = ''] = line.split('\t')
    const name = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')
    if (!isAlias(name)) continue
    // An annotated tag comes twice: its tag object, then the commit it's on (^{}).
    if (ref.endsWith('^{}')) aliases.get(name).commit = sha
    else aliases.set(name, { commit: sha, ref: sha })
  }
  return aliases
}

// The exact release a commit carries (v1.1.1), for naming where an alias is now.
function releaseAt(cwd, prefix, commit) {
  try {
    const tags = git(cwd, 'tag', '--points-at', commit).split('\n')
    return tags.find((tag) => tag.startsWith(prefix) && /^\d+\.\d+\.\d+/.test(tag.slice(prefix.length))) ?? null
  } catch {
    return null
  }
}

// Puts the release's major alias on its commit, once the release is pushed: moves v1 there on a patch
// or minor (asking first, since everything pinned to v1 gets it), or makes v2 for v2.0.0, leaving v1
// where it is. Annotated, named for itself, as infinitetoken/Workflows' own move-major-tag.sh made them.
// The force push only replaces the alias where it was when asked about, so one moved meanwhile (another
// release) isn't dragged back.
async function placeMajorAlias(cwd, { aliases, prefix, version, tag, remote, yes }) {
  const alias = `${prefix}${version.split('.')[0]}`
  const commit = git(cwd, 'rev-parse', 'HEAD')
  const short = (sha) => sha.slice(0, 7)
  const now = aliases.get(alias)?.commit

  if (now) {
    const from = releaseAt(cwd, prefix, now)
    const fromLabel = from ? `${from} (${short(now)})` : short(now)
    let behind = false
    try {
      git(cwd, 'merge-base', '--is-ancestor', now, commit)
      behind = true
    } catch {
      behind = false
    }
    if (!behind) log.warn(`${alias} is on ${short(now)}, which ${tag} doesn't build on (another branch, or a commit not fetched here).`)
    if (!yes) {
      const ok = canAsk() && (await confirm(`Move ${alias} from ${fromLabel} to ${tag} (${short(commit)})? Everything pinned to ${alias} gets ${tag}.`, { default: false }))
      if (!ok) {
        log.info(`${alias} stays on ${fromLabel}, so nothing pinned to ${alias} gets ${tag}. The next release moves it.`)
        return
      }
    }
  }

  exec(`git tag -fa ${alias} -m ${alias} ${commit}`, cwd)
  try {
    exec(`git push ${now ? `--force-with-lease=refs/tags/${alias}:${aliases.get(alias).ref} ` : ''}${remote} refs/tags/${alias}`, cwd)
  } catch {
    log.fail(`Couldn't push ${alias} (above). If it moved on ${remote} while this ran, it was left there. The release itself is pushed.`)
    process.exit(1)
  }
  if (now) {
    log.succeed(`Moved ${alias} to ${tag}.`)
  } else {
    const older = [...aliases.keys()].sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
    log.succeed(`Made ${alias} at ${tag}.${older.length ? ` ${older.join(', ')} stay where they are, for whatever is pinned to them.` : ''}`)
  }
}

export const command = Program.command('release', '<bump>')
  .description("Bump the version (and app.json expo.version), commit, tag and git push --follow-tags, then move the repo's major alias tag (v1) when it keeps one (bump is major, minor, or patch)")
  .option('y', 'yes', null, 'Move the major alias tag without asking')
  .action(async (options) => {
    const cwd = process.cwd()
    const bump = options.bump
    const yes = Boolean(options.yes)

    if (!BUMPS.includes(bump)) {
      log.fail(`"${bump}" is not a valid bump: use one of: ${BUMPS.join(', ')}`)
      process.exit(1)
    }

    // npm version checks this itself, but it no longer commits here (see below).
    requireCleanTree(cwd)

    // Moving a major alias asks first, so with no terminal to ask in that's settled before anything changes.
    const prefix = npmConfig('tag-version-prefix', cwd, 'v')
    const remote = pushRemote(cwd)
    const aliases = majorAliases(cwd, prefix, remote)
    const { version: current, scripts = {} } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    const moving = aliases?.has(`${prefix}${nextMajor(current, bump)}`)
    if (moving && !yes && !canAsk()) {
      log.fail(`release asks before moving ${prefix}${nextMajor(current, bump)}, and there is no terminal to ask in. Run it in a terminal, or pass --yes.`)
      process.exit(1)
    }

    // Everything the push sets off runs here first, so a failure stops before anything is bumped: CI
    // (npm ci, then npm run verify) and the web deploy's build. Verify is left to whichever of those
    // already runs it: a preversion script (npm version runs it before changing anything) or a web
    // build like build:web's "npm run verify && expo export". A verify that already includes the web
    // build (a Nuxt site's "npm run build") covers that too.
    // Without a verify, the lint, test and typecheck a preversion script runs are left to it too.
    const webBuild = webBuildCommand(cwd)
    if (runsStep(scripts.preversion, 'npm run verify', scripts) || runsStep(webBuild, 'npm run verify', scripts)) {
      checkLockfile(cwd)
      installIfMissing(cwd)
      checkInstalled(cwd)
    } else {
      runVerify(cwd, { skip: ['lint', 'test', 'typecheck'].filter((name) => runsStep(scripts.preversion, `npm run ${name}`, scripts)) })
    }
    if (webBuild && !runsStep(scripts.verify, webBuild, scripts)) exec(webBuild, cwd)

    // Bumps package.json (and the lockfile) and runs the preversion/version/postversion scripts, but
    // leaves the commit and tag to us, so app.json can go in the same commit.
    exec(`npm version ${bump} --no-git-tag-version`, cwd)
    const { version } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))

    const files = ['package.json']
    if (existsSync(join(cwd, 'package-lock.json'))) files.push('package-lock.json')
    if (syncAppJsonVersion(cwd, version)) files.push('app.json')

    const tag = `${prefix}${version}`
    const message = npmConfig('message', cwd, '%s').replace(/%s/g, version)
    exec(`git add ${files.join(' ')}`, cwd)
    exec(`git commit -m "${message}"`, cwd)
    // Annotated, like npm's: git push --follow-tags only pushes annotated tags.
    exec(`git tag -a ${tag} -m "${message}"`, cwd)
    exec('git push --follow-tags', cwd)

    log.succeed(`Released ${tag}.`)
    if (aliases) await placeMajorAlias(cwd, { aliases, prefix, version, tag, remote, yes })
  })
