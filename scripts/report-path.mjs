/**
 * Default markdown report path for eval scripts.
 * Prefer AG_REPORT_DIR, then a local docs dir that already exists
 * (Windows checkout or this computer), else the current working directory.
 */
import fs from 'node:fs'
import path from 'node:path'

const CANDIDATES = [
  'D:/agent-nonlinear/docs',
  '/workspace/agent-nonlinear/docs',
]

export function defaultReportPath(filename) {
  if (process.env.AG_REPORT_DIR) return path.join(process.env.AG_REPORT_DIR, filename)
  for (const dir of CANDIDATES) {
    if (fs.existsSync(dir)) return path.join(dir, filename)
  }
  return path.join(process.cwd(), filename)
}
