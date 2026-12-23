import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

let cachedToken: string | null = null

export async function getGithubToken(): Promise<string> {
  if (cachedToken) return cachedToken
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (envToken) {
    cachedToken = envToken.trim()
    return cachedToken
  }
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 5000 })
    const token = stdout.trim()
    if (!token) throw new Error('gh auth token returned empty output')
    cachedToken = token
    return token
  } catch (err) {
    throw new Error(
      `Unable to resolve GitHub token. Set GITHUB_TOKEN/GH_TOKEN or authenticate with 'gh auth login'. (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    )
  }
}
