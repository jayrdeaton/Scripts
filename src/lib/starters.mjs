import { homedir } from 'node:os'
import { join } from 'node:path'

const DEV_DIR = join(homedir(), 'Developer')

// The Expo starters a new project can come from. `dir` is Jay's own checkout, which `expo new` pulls
// and copies its last commit from.
export const STARTERS = {
  // Apps: Redux, theming and the @rific packages, with a demo of each
  rific: { name: 'Rific-Starter', repo: 'git@github.com:jayrdeaton/Rific-Starter.git', dir: join(DEV_DIR, 'Rific-Starter') },
  // Games: a pack on @tastic/shell, with two sample games
  tastic: { name: 'Tastic-Starter', repo: 'git@github.com:jayrdeaton/Tastic-Starter.git', dir: join(DEV_DIR, 'Tastic-Starter') }
}

export const STARTER_KEYS = Object.keys(STARTERS)

export const DEFAULT_STARTER = 'rific'
