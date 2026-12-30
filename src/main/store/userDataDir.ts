import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The display name changed from "MuseIsle" to "MuseIsle Reborn", and Electron
 * derives the default userData directory from the app/product name. Without
 * pinning, an upgraded install could open an empty data directory and look
 * like every account, proxy and login session vanished.
 *
 * Resolution order: keep whichever directory already holds real data
 * (legacy `MuseIsle`, legacy package-name `museisle`, or the current
 * default); fresh installs use the current default unchanged.
 */
export function resolveUserDataDir(
  appDataDir: string,
  defaultUserDataDir: string,
  pathExists: (path: string) => boolean = existsSync
): string {
  const candidates = [
    join(appDataDir, 'MuseIsle'),
    join(appDataDir, 'museisle'),
    defaultUserDataDir
  ]
  for (const candidate of candidates) {
    if (
      pathExists(join(candidate, 'accounts.json')) ||
      pathExists(join(candidate, 'settings.json'))
    ) {
      return candidate
    }
  }
  return defaultUserDataDir
}
