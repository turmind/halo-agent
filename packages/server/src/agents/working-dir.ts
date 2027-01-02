import path from 'node:path'
import fs from 'node:fs/promises'

const WORKING_DIR_PROBLEM = {
  outside: 'is outside the workspace',
  not_dir: 'is not a directory',
  missing: 'does not exist',
} as const

/** `message` is the English text agents and API callers read; `reason` is for
 *  a caller that words the problem itself (the `@scope` chat notice). */
export class WorkingDirError extends Error {
  constructor(readonly reason: keyof typeof WORKING_DIR_PROBLEM, input: string) {
    super(`working_dir "${input}" ${WORKING_DIR_PROBLEM[reason]}`)
  }
}

/**
 * Resolve a working-directory argument against a workspace root: absolute or
 * workspace-relative, must stay inside the workspace and be an existing
 * directory. Returns the absolute path. One copy of the rule for a sub-agent's
 * `working_dir` (SessionManager.resolveWorkingDir), `halo cli --dir`, and the
 * cron job folder (REST write points + fire-time check). Standalone so the
 * cron routes / runner can use it without building a SessionManager.
 */
export async function resolveWorkingDir(workspaceRoot: string, input: string): Promise<string> {
  const resolved = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(workspaceRoot, input)
  const wsRoot = path.resolve(workspaceRoot)
  if (resolved !== wsRoot && !resolved.startsWith(wsRoot + path.sep)) {
    throw new WorkingDirError('outside', input)
  }
  try {
    const stat = await fs.stat(resolved)
    if (!stat.isDirectory()) throw new WorkingDirError('not_dir', input)
  } catch (err) {
    if (err instanceof WorkingDirError) throw err
    throw new WorkingDirError('missing', input)
  }
  return resolved
}
