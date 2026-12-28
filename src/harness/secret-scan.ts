import fs from 'node:fs'
import path from 'node:path'
import { SECRET_LEAK_RE } from './memory'

export interface SecretFinding {
  file: string
  line: number
  label: string
}

export interface ScanResult {
  findings: SecretFinding[]
  /** Files that could not be read to the end, so nobody knows what is in them. */
  unscanned: string[]
}

const PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'api_key_or_token', re: SECRET_LEAK_RE },
  { label: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { label: 'aws_secret', re: /AWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?[A-Za-z0-9/+=]{20,}/ },
  { label: 'github_env_token', re: /(?:GH_TOKEN|GITHUB_TOKEN)\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'openai_env_key', re: /OPENAI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ },
  { label: 'gemini_env_key', re: /GEMINI_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/ }
]

const CHUNK_BYTES = 1024 * 1024
/** Kept from an unfinished line for the next chunk; longer than any key. */
const OVERLAP_CHARS = 4096

function secretLabel(line: string): string | undefined {
  // UTF-16 puts a zero byte beside every letter of a key.
  const readings = line.includes('\0') ? [line, line.replaceAll('\0', '')] : [line]
  return PATTERNS.find(({ re }) => readings.some((text) => re.test(text)))?.label
}

/** Reads every byte, pictures and other binaries included: a key can sit in any of them. */
function scanFile(fullPath: string, file: string): SecretFinding[] {
  const findings: SecretFinding[] = []
  let line = 1
  const check = (text: string): void => {
    const label = findings.at(-1)?.line === line ? undefined : secretLabel(text)
    if (label) findings.push({ file, line, label })
  }
  const fd = fs.openSync(fullPath, 'r')
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES)
    let rest = ''
    for (let size = fs.readSync(fd, chunk); size > 0; size = fs.readSync(fd, chunk)) {
      // One character per byte, so a chunk can end anywhere. Keys are plain ASCII.
      const lines = (rest + chunk.toString('latin1', 0, size)).split('\n')
      rest = lines.pop() ?? ''
      for (const text of lines) {
        check(text)
        line += 1
      }
      if (rest.length > OVERLAP_CHARS) {
        check(rest)
        rest = rest.slice(-OVERLAP_CHARS)
      }
    }
    check(rest)
  } finally {
    fs.closeSync(fd)
  }
  return findings
}

export function scanFiles(root: string, files: string[]): ScanResult {
  const result: ScanResult = { findings: [], unscanned: [] }
  for (const file of files) {
    const full = path.join(root, file)
    try {
      // Git stores a link as its target path and a nested repository as a commit id, not their content.
      if (fs.lstatSync(full).isFile()) result.findings.push(...scanFile(full, file))
    } catch {
      result.unscanned.push(file)
    }
  }
  return result
}
