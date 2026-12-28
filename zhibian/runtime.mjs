import fs from 'node:fs'
import path from 'node:path'

export function pythonExecutable() {
  const runtime = path.resolve(import.meta.dirname, '../runtime')
  const executable = path.join(runtime, 'python', 'python.exe')
  if (process.platform === 'win32' && path.dirname(process.execPath) === runtime && fs.existsSync(executable))
    return executable
  return process.platform === 'win32' ? 'python' : 'python3'
}
