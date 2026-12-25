/**
 * One place that answers "is this repository local or remote?".
 *
 * Both halves of the actionable surface (`gitops.js`) and the newer read-only
 * views (`graph.js`, `sync.js`) must agree on:
 *   - where the repository really lives (local path vs ssh context), and
 *   - that the caller-supplied path stays inside the workspace (the same
 *     containment proof the local branch has always had).
 *
 * A remote workspace is a local mirror directory carrying `.remote-ssh.json`;
 * its repositories are addressed by mirror spelling but executed over ssh.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { failed, resolveLocalRepo } from './op-common.js'
import { localToRemote, readRemoteMarker } from './remote.js'

/**
 * Resolve a panel-supplied repository path.
 * @param {string} repo
 * @returns {{ ok:true, root:string, remote?:{ info:object, mirrorRoot:string, remotePath:string, remoteDir:string } }
 *   | { ok:false, error:string, detail:string }}
 */
export function resolveTarget(repo) {
  const local = resolveLocalRepo(repo)
  if (!local.ok) return local
  const marker = readRemoteMarker(local.root)
  if (marker) {
    const mapped = localToRemote(marker, local.root)
    if (!mapped.ok) return failed(mapped.error, mapped.detail)
    return {
      ok: true,
      root: local.root,
      remote: {
        info: marker.info,
        mirrorRoot: marker.mirrorRoot,
        remotePath: marker.remotePath,
        remoteDir: mapped.remoteDir,
      },
    }
  }
  if (!existsSync(join(local.root, '.git'))) return failed('not-a-repo', local.root)
  return { ok: true, root: local.root }
}
