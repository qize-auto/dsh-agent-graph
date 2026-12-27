import path from 'node:path'

// Reports go only where the caller chose to write.
export function defaultReportPath(filename) {
  return path.join(process.env.AG_REPORT_DIR || process.cwd(), filename)
}
