// @ts-nocheck
/**
 * GitHubAuto — one-click release of OpenCode plugins to GitHub, npm and OpenDock.
 *
 * Tools (namespace `githubauto`):
 *   githubauto_check          inspect a plugin project and show what is missing
 *   githubauto_prepare        make package.json / LICENSE / README / .gitignore / workflow release-ready
 *   githubauto_publish        prepare + push to GitHub + publish to npm + GitHub Release + submit to OpenDock
 *   githubauto_opendock_submit  submit an already published npm package to OpenDock
 *
 * Credentials (never printed):
 *   GitHub: options.githubToken, GITHUB_TOKEN, GH_TOKEN, or ~/.config/gh/hosts.yml
 *   npm:    options.npmToken, NPM_TOKEN, NODE_AUTH_TOKEN, or ~/.npmrc _authToken
 *
 * Options (plugins entry `options`):
 *   githubToken, npmToken, owner, repo, branch, visibility ("public"|"private"), license,
 *   tagPrefix, npmRegistry, opendockUrl, npmPublish, opendockSubmit, createRepo,
 *   createRelease, workflow
 */
import { Plugin } from "@opencode/plugin"
import { GithubautoRpc } from "./rpc.ts"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { gzipSync } from "node:zlib"

const VERSION = "0.2.0"
const DEFAULT_OPENDOCK = "https://www.opendock.net"
const NPM_REGISTRY = "https://registry.npmjs.org"
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
const UA = `opencode-githubauto/${VERSION}`

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function slugRepoName(name: string): string {
  return String(name).replace(/^@[^/]+\//, "")
}

function isSemver(v: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(v || ""))
}

const NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

function expandDir(raw: string): string {
  let s = raw.trim()
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = path.join(os.homedir(), s.slice(1))
  return path.resolve(s)
}

function resolvePluginDir(input: unknown, workspace: string): string {
  const raw = typeof input === "string" && input.trim() ? input.trim() : workspace
  const dir = expandDir(raw)
  return dir
}

function readPkg(dir: string): any {
  const file = path.join(dir, "package.json")
  if (!existsSync(file)) throw new Error(`package.json not found in ${dir}`)
  let pkg: any
  try {
    pkg = JSON.parse(readFileSync(file, "utf8"))
  } catch (err) {
    throw new Error(`package.json is not valid JSON: ${msg(err)}`)
  }
  if (!pkg || typeof pkg !== "object") throw new Error("package.json is not an object")
  return pkg
}

// ---------------------------------------------------------------- credentials

function settingsFilePath(): string {
  if (process.env.OPENCODE_GITHUBAUTO_SETTINGS) return path.resolve(process.env.OPENCODE_GITHUBAUTO_SETTINGS)
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "githubauto", "settings.json")
}

function readSavedSettings(): { githubToken?: string; npmToken?: string } {
  try {
    const parsed = JSON.parse(readFileSync(settingsFilePath(), "utf8"))
    const out: { githubToken?: string; npmToken?: string } = {}
    if (typeof parsed?.githubToken === "string" && parsed.githubToken.trim()) out.githubToken = parsed.githubToken.trim()
    if (typeof parsed?.npmToken === "string" && parsed.npmToken.trim()) out.npmToken = parsed.npmToken.trim()
    return out
  } catch {
    return {}
  }
}

async function writeSavedSettings(next: { githubToken?: string; npmToken?: string }) {
  const file = settingsFilePath()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
}

function maskToken(token: string): string {
  if (!token) return ""
  if (token.length <= 10) return `${token.slice(0, 2)}…${token.slice(-2)}`
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

function readGithubAuth(options: Record<string, unknown>) {
  const saved = readSavedSettings()
  if (saved.githubToken) {
    return { token: saved.githubToken, source: "设置页 (Settings)" }
  }
  if (typeof options.githubToken === "string" && options.githubToken.trim()) {
    return { token: options.githubToken.trim(), source: "plugin options (githubToken)" }
  }
  for (const key of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const v = process.env[key]
    if (v && v.trim()) return { token: v.trim(), source: `env ${key}` }
  }
  const ghHosts = path.join(os.homedir(), ".config", "gh", "hosts.yml")
  try {
    const text = readFileSync(ghHosts, "utf8")
    const m = text.match(/oauth_token:\s*['"]?([A-Za-z0-9_]+)['"]?/)
    if (m) return { token: m[1], source: ghHosts }
  } catch {}
  return { token: "", source: "" }
}

function readNpmAuth(options: Record<string, unknown>) {
  const saved = readSavedSettings()
  if (saved.npmToken) {
    return { token: saved.npmToken, source: "设置页 (Settings)" }
  }
  if (typeof options.npmToken === "string" && options.npmToken.trim()) {
    return { token: options.npmToken.trim(), source: "plugin options (npmToken)" }
  }
  for (const key of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    const v = process.env[key]
    if (v && v.trim()) return { token: v.trim(), source: `env ${key}` }
  }
  const npmrc = path.join(os.homedir(), ".npmrc")
  try {
    const text = readFileSync(npmrc, "utf8")
    const m = text.match(/^\s*\/\/[^\s]*:_authToken\s*=\s*['"]?([^'"\s]+)['"]?/m) || text.match(/^\s*_authToken\s*=\s*['"]?([^'"\s]+)['"]?/m)
    if (m && !m[1].startsWith("$")) return { token: m[1], source: npmrc }
  } catch {}
  return { token: "", source: "" }
}

// ---------------------------------------------------------------- GitHub API

async function ghApi(token: string, method: string, apiPath: string, body?: any) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": UA,
  }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  if (!res.ok) {
    const why = data?.message || text || res.statusText
    let hint = ""
    if (String(why).toLowerCase().includes("workflow")) {
      hint = " (the GitHub token needs the `workflow` scope / Workflows write permission to upload .github/workflows files)"
    } else if (res.status === 401) {
      hint = " (GitHub token is missing or invalid)"
    } else if (res.status === 403 && /rate limit/i.test(String(why))) {
      hint = " (GitHub API rate limit exceeded)"
    }
    const err: any = new Error(`GitHub API ${method} ${apiPath} failed: ${res.status} ${why}${hint}`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

async function ghMaybe404(promise: Promise<any>) {
  try {
    return await promise
  } catch (err: any) {
    if (err?.status === 404 || err?.status === 409) return null
    throw err
  }
}

async function validateGithubToken(token: string) {
  if (!token) return { ok: false, message: "未配置 GitHub Token" }
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": UA,
      },
    })
    const text = await res.text()
    let data: any = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {}
    if (res.status === 401) return { ok: false, message: "Token 无效或已过期 (401)" }
    if (!res.ok) return { ok: false, message: `GitHub 验证失败：HTTP ${res.status} ${data?.message || ""}`.trim() }
    const login = data?.login || ""
    const scopesRaw = res.headers.get("x-oauth-scopes")
    let scopes: string[] | undefined
    let note = ""
    if (scopesRaw !== null) {
      scopes = scopesRaw.split(",").map((s) => s.trim()).filter(Boolean)
      const missing = ["repo", "workflow"].filter((s) => !scopes.includes(s))
      if (missing.length) note = `；提示：缺少 ${missing.join(" / ")} scope（classic Token 发布需要 repo 和 workflow）`
    }
    const result: any = {
      ok: true,
      login,
      message: `验证通过：GitHub 用户 ${login}${scopes ? `（scopes: ${scopes.join(", ") || "无"}）` : "（fine-grained token）"}${note}`,
    }
    if (scopes) result.scopes = scopes
    return result
  } catch (err) {
    return { ok: false, message: `GitHub 验证出错：${msg(err)}` }
  }
}

async function validateNpmToken(token: string, registry: string) {
  if (!token) return { ok: false, message: "未配置 npm Token" }
  try {
    const base = String(registry || NPM_REGISTRY).replace(/\/+$/, "")
    const res = await fetch(`${base}/-/whoami`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": UA },
    })
    const text = await res.text()
    let data: any = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {}
    if (res.status === 401 || res.status === 403) return { ok: false, message: `Token 无效或无权限 (${res.status})` }
    if (!res.ok) return { ok: false, message: `npm 验证失败：HTTP ${res.status} ${data?.error || data?.message || ""}`.trim() }
    return { ok: true, username: data?.username || "", message: `验证通过：npm 用户 ${data?.username || "(unknown)"}` }
  } catch (err) {
    return { ok: false, message: `npm 验证出错：${msg(err)}` }
  }
}

// ---------------------------------------------------------------- ignore / files

function globToRegex(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/").replace(/^\.\//, "")
  let re = ""
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === "*") {
      if (p[i + 1] === "*") {
        i++
        if (p[i + 1] === "/") {
          i++
          re += "(?:.*/)?"
        } else {
          re += ".*"
        }
      } else {
        re += "[^/]*"
      }
    } else if (c === "?") {
      re += "[^/]"
    } else if ("\\^$+?.()|{}[]".includes(c)) {
      re += `\\${c}`
    } else {
      re += c
    }
  }
  return new RegExp(`^${re}$`)
}

function makeIgnoreMatcher(root: string): (rel: string) => boolean {
  let text = ""
  for (const name of [".npmignore", ".gitignore"]) {
    const f = path.join(root, name)
    if (existsSync(f)) {
      try {
        text = readFileSync(f, "utf8")
      } catch {}
      if (name === ".npmignore") break
    }
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
  if (!lines.length) return () => false
  return (rel: string) => {
    let ignored = false
    for (let line of lines) {
      let neg = false
      if (line.startsWith("!")) {
        neg = true
        line = line.slice(1)
      }
      const dirOnly = line.endsWith("/")
      const pat = line.replace(/^\.\//, "").replace(/^\//, "").replace(/\/$/, "")
      if (!pat) continue
      let hit = false
      if (!pat.includes("*") && !pat.includes("?")) {
        if (!pat.includes("/")) {
          hit = rel === pat || rel.startsWith(pat + "/") || rel.split("/").includes(pat)
        } else {
          hit = rel === pat || rel.startsWith(pat + "/")
        }
      } else {
        const re = globToRegex(pat.includes("/") ? (dirOnly ? pat + "/**" : pat) : `**/${pat}`)
        hit = re.test(rel) || (dirOnly && rel.startsWith(pat + "/"))
      }
      if (hit) ignored = !neg
    }
    return ignored
  }
}

function walkFiles(root: string, rel = ""): string[] {
  const out: string[] = []
  const abs = rel ? path.join(root, rel) : root
  let entries: any[] = []
  try {
    entries = readdirSync(abs, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name === ".git" || e.name === "node_modules" || e.name === ".DS_Store" || e.name === "Thumbs.db") continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...walkFiles(root, r))
    else if (e.isFile()) out.push(r)
  }
  return out
}

function collectFiles_to_upload(dir: string, extra?: Record<string, string>) {
  const ignored = makeIgnoreMatcher(dir)
  const isIgnoredDefault = (rel: string) => {
    const base = path.posix.basename(rel)
    if (rel.startsWith(".git/") || rel.startsWith("node_modules/")) return true
    if (/^\.env(\.|$)/.test(base)) return true
    if (/\.(log|tgz)$/i.test(base)) return true
    return false
  }
  const files: string[] = []
  const skipped: string[] = []
  for (const rel of walkFiles(dir)) {
    if (ignored(rel) || isIgnoredDefault(rel)) continue
    try {
      if (statSync(path.join(dir, rel)).size > MAX_UPLOAD_BYTES) {
        skipped.push(`${rel} (>${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB)`)
        continue
      }
    } catch {}
    files.push(rel)
  }
  if (extra) {
    for (const rel of Object.keys(extra)) {
      const clean = rel.replace(/\\/g, "/")
      if (!files.includes(clean)) files.push(clean)
    }
  }
  files.sort()
  return { files, skipped }
}

/** Files npm would pack according to package.json `files` (with sensible fallbacks). */
function selectPackFiles(dir: string, pkg: any, extra?: Record<string, string>): string[] {
  const all = walkFiles(dir)
  for (const rel of Object.keys(extra || {})) {
    const clean = rel.replace(/\\/g, "/")
    if (!all.includes(clean)) all.push(clean)
  }
  const ignored = makeIgnoreMatcher(dir)
  const topEntries = new Set(readdirSync(dir))
  for (const rel of Object.keys(extra || {})) topEntries.add(rel.replace(/\\/g, "/").split("/")[0])
  const selected = new Set<string>()
  const addIfExists = (rel: string) => {
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "")
    if (all.includes(clean)) selected.add(clean)
  }
  addIfExists("package.json")
  for (const name of topEntries) {
    if (/^(readme|license|licence|copying|notice)(\.|$)/i.test(name)) addIfExists(name)
  }
  if (typeof pkg.main === "string") addIfExists(pkg.main)
  if (pkg.bin) {
    if (typeof pkg.bin === "string") addIfExists(pkg.bin)
    else if (typeof pkg.bin === "object") for (const v of Object.values(pkg.bin)) if (typeof v === "string") addIfExists(v)
  }
  if (Array.isArray(pkg.files) && pkg.files.length) {
    for (const raw of pkg.files) {
      if (typeof raw !== "string" || !raw.trim()) continue
      const entry = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "")
      if (entry.startsWith("!")) {
        const re = globToRegex(entry.slice(1).replace(/\/$/, "/**"))
        for (const f of [...selected]) if (re.test(f)) selected.delete(f)
        continue
      }
      const clean = entry.replace(/\/$/, "")
      const isDir = topEntries.has(clean) && (walkFiles(dir, clean).length > 0 || existsSync(path.join(dir, clean)))
      if (!entry.includes("*") && !entry.includes("?")) {
        if (isDir) {
          for (const f of all) if (f === clean || f.startsWith(clean + "/")) selected.add(f)
        } else {
          addIfExists(clean)
        }
      } else {
        const re = globToRegex(clean.endsWith("/**") ? clean : clean)
        for (const f of all) if (re.test(f)) selected.add(f)
      }
    }
  } else {
    for (const f of all) if (!ignored(f)) selected.add(f)
  }
  // npm always skips these even when matched loosely
  for (const f of [...selected]) {
    if (f.startsWith(".git/") || f.startsWith("node_modules/")) selected.delete(f)
  }
  if (extra) for (const rel of Object.keys(extra)) selected.add(rel.replace(/\\/g, "/"))
  return [...selected].sort()
}

// ---------------------------------------------------------------- tar.gz pack

function writeAscii(buf: Buffer, offset: number, len: number, str: string) {
  const b = Buffer.from(str, "utf8")
  b.copy(buf, offset, 0, Math.min(b.length, len))
}

function writeOctal(buf: Buffer, offset: number, len: number, value: number) {
  const s = Math.max(0, Math.floor(value)).toString(8).padStart(len - 1, "0").slice(-(len - 1))
  buf.write(s, offset, len - 1, "ascii")
  buf[offset + len - 1] = 0
}

function tarHeader(name: string, size: number, mode = 0o644): Buffer {
  const buf = Buffer.alloc(512)
  let prefix = ""
  let base = name
  if (Buffer.byteLength(name) > 100) {
    let idx = name.length
    while (idx > 0) {
      idx = name.lastIndexOf("/", idx - 1)
      if (idx <= 0) break
      const p = name.slice(0, idx)
      const s = name.slice(idx + 1)
      if (Buffer.byteLength(p) <= 155 && Buffer.byteLength(s) <= 100) {
        prefix = p
        base = s
        break
      }
    }
  }
  writeAscii(buf, 0, 100, base)
  writeOctal(buf, 100, 8, mode)
  writeOctal(buf, 108, 8, 0)
  writeOctal(buf, 116, 8, 0)
  writeOctal(buf, 124, 12, size)
  writeOctal(buf, 136, 12, Math.floor(Date.now() / 1000))
  buf.fill(0x20, 148, 156)
  buf[156] = 0x30
  buf.write("ustar\0", 257, 6, "ascii")
  buf.write("00", 263, 2, "ascii")
  writeAscii(buf, 265, 32, "")
  writeAscii(buf, 297, 32, "")
  writeOctal(buf, 329, 8, 0)
  writeOctal(buf, 337, 8, 0)
  writeAscii(buf, 345, 155, prefix)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += buf[i]
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii")
  return buf
}

function buildTarball(dir: string, files: string[], extra?: Record<string, string>) {
  const chunks: Buffer[] = []
  for (const rel of files) {
    let data: Buffer
    if (extra && Object.prototype.hasOwnProperty.call(extra, rel)) data = Buffer.from(extra[rel], "utf8")
    else data = readFileSync(path.join(dir, rel))
    chunks.push(tarHeader(`package/${rel}`, data.length, 0o644))
    chunks.push(data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad))
  }
  chunks.push(Buffer.alloc(1024))
  const tar = Buffer.concat(chunks)
  return gzipSync(tar, { level: 9 })
}

// ---------------------------------------------------------------- prepare

function hasRootFile(dir: string, re: RegExp): boolean {
  try {
    return readdirSync(dir).some((n) => re.test(n))
  } catch {
    return false
  }
}

function prepareRequest(dir: string, pkg: any, opts: any) {
  const out = JSON.parse(JSON.stringify(pkg))
  const writes: Record<string, string> = {}
  const notes: string[] = []
  const warnings: string[] = []

  if (out.private === true) {
    delete out.private
    notes.push("package.json: removed `private: true`")
  }
  if (opts.version && out.version !== opts.version) {
    out.version = opts.version
    notes.push(`package.json: version -> ${opts.version}`)
  }
  if (!out.name) throw new Error("package.json has no `name`")
  if (!out.version) throw new Error("package.json has no `version`")
  if (!out.description) {
    out.description = `${out.name} — an OpenCode plugin`
    notes.push("package.json: added description")
  }
  const keywords = Array.isArray(out.keywords) ? out.keywords.slice() : []
  if (!keywords.includes("opencode-plugin")) {
    keywords.push("opencode-plugin")
    notes.push("package.json: added keyword `opencode-plugin`")
  }
  if (!keywords.includes("opencode")) keywords.push("opencode")
  out.keywords = keywords
  if (!out.license) {
    out.license = opts.license || "MIT"
    notes.push(`package.json: license -> ${out.license}`)
  }
  if (opts.owner && opts.repo) {
    const repoUrl = `https://github.com/${opts.owner}/${opts.repo}`
    if (!out.repository) {
      out.repository = { type: "git", url: `${repoUrl}.git` }
      notes.push(`package.json: repository -> ${repoUrl}`)
    }
    if (!out.homepage) {
      out.homepage = `${repoUrl}#readme`
      notes.push("package.json: added homepage")
    }
    if (!out.bugs) {
      out.bugs = { url: `${repoUrl}/issues` }
      notes.push("package.json: added bugs")
    }
  } else if (!out.repository) {
    warnings.push("repository not set (no GitHub owner known yet; will be filled during publish)")
  }
  if (!out.engines) {
    out.engines = { opencode: ">=2.0.0" }
    notes.push("package.json: added engines.opencode")
  }
  if (JSON.stringify(out) !== JSON.stringify(pkg)) {
    writes["package.json"] = JSON.stringify(out, null, 2) + "\n"
  }

  if (!hasRootFile(dir, /^(readme)(\.|$)/i) && !writes["README.md"]) {
    const firstLine = String(out.description || "").split("\n")[0]
    writes["README.md"] =
      `# ${out.name}\n\n${firstLine}\n\n## Install\n\n\`\`\`bash\nopencode plugin add ${out.name}\n\`\`\`\n\nOr add \`${out.name}\` to the \`plugins\` array in \`opencode.json(c)\`.\n`
    notes.push("created README.md")
  }
  if (!hasRootFile(dir, /^(licen[cs]e|copying)(\.|$)/i) && String(out.license || "").toUpperCase() === "MIT" && !writes["LICENSE"]) {
    const year = new Date().getFullYear()
    let author = "The plugin author"
    if (typeof out.author === "string") author = out.author
    else if (out.author && typeof out.author.name === "string") author = out.author.name
    else if (opts.owner) author = opts.owner
    writes["LICENSE"] =
      `MIT License\n\nCopyright (c) ${year} ${author}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n`
    notes.push("created LICENSE (MIT)")
  }
  if (!existsSync(path.join(dir, ".gitignore")) && !writes[".gitignore"]) {
    writes[".gitignore"] = "node_modules/\n*.log\n.env\n.env.*\n*.tgz\n.DS_Store\nThumbs.db\n"
    notes.push("created .gitignore")
  }
  const workflowPath = ".github/workflows/publish.yml"
  if (opts.workflow !== false && !existsSync(path.join(dir, workflowPath)) && !writes[workflowPath]) {
    writes[workflowPath] = `name: Publish plugin

on:
  push:
    tags:
      - "v*"

permissions:
  contents: write
  id-token: write

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
          registry-url: "https://registry.npmjs.org"
      - name: Publish to npm when the version is new
        run: |
          NAME=$(node -p "require('./package.json').name")
          VERSION=$(node -p "require('./package.json').version")
          if npm view "\${NAME}@\${VERSION}" version >/dev/null 2>&1; then
            echo "\${NAME}@\${VERSION} is already published; skipping npm publish"
          else
            npm publish --access public --provenance
          fi
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}
      - name: Create GitHub Release
        run: |
          gh release view "\${GITHUB_REF_NAME}" >/dev/null 2>&1 || gh release create "\${GITHUB_REF_NAME}" --generate-notes --title "\${GITHUB_REF_NAME}"
        env:
          GH_TOKEN: \${{ github.token }}
`
    notes.push(`created ${workflowPath}`)
  }
  return { pkg: out, writes, notes, warnings }
}

async function applyWrites(dir: string, writes: Record<string, string>) {
  for (const [rel, content] of Object.entries(writes)) {
    const abs = path.join(dir, rel)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
}

// ---------------------------------------------------------------- npm registry

function registryBase(options: Record<string, unknown> | string = {}): string {
  if (typeof options === "string") return options.replace(/\/+$/, "") || NPM_REGISTRY
  const v = typeof options?.npmRegistry === "string" ? options.npmRegistry.trim() : ""
  return (v || NPM_REGISTRY).replace(/\/+$/, "")
}

async function npmVersionExists(name: string, version: string, registry: string = NPM_REGISTRY): Promise<boolean | null> {
  try {
    const base = String(registry || NPM_REGISTRY).replace(/\/+$/, "")
    const url = `${base}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
    const res = await fetch(url, { headers: { "User-Agent": UA } })
    if (res.status === 404) return false
    if (res.ok) return true
    return null
  } catch {
    return null
  }
}

function createTarballForPublish(dir: string, pkg: any, extra?: Record<string, string>) {
  const files = selectPackFiles(dir, pkg, extra)
  const tgz = buildTarball(dir, files, extra)
  const shasum = createHash("sha1").update(tgz).digest("hex")
  const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64")
  return { files, tgz, shasum, integrity, bytes: tgz.length }
}

async function publishToNpm(dir: string, pkg: any, token: string, registry: string = NPM_REGISTRY) {
  const name: string = pkg.name
  const version: string = pkg.version
  const base = String(registry || NPM_REGISTRY).replace(/\/+$/, "")
  if (!NPM_NAME_RE.test(name)) throw new Error(`Invalid npm package name: ${name}`)
  if (!isSemver(version)) throw new Error(`Invalid semver version: ${version}`)
  const { files, tgz, shasum, integrity, bytes } = createTarballForPublish(dir, pkg)
  const baseName = name.replace(/^@[^/]+\//, "")
  const tarballUrl = `${base}/${name}/-/${baseName}-${version}.tgz`
  const versionObj = {
    ...pkg,
    _id: `${name}@${version}`,
    dist: { integrity, shasum, tarball: tarballUrl },
  }
  let readme = ""
  for (const cand of ["README.md", "readme.md", "README", "README.txt"]) {
    const f = path.join(dir, cand)
    if (existsSync(f)) {
      try {
        readme = readFileSync(f, "utf8")
      } catch {}
      break
    }
  }
  const body: any = {
    _id: name,
    name,
    description: pkg.description || "",
    "dist-tags": { latest: version },
    versions: { [version]: versionObj },
    readme,
    readmeFilename: "README.md",
    _attachments: {
      [`${name}-${version}.tgz`]: {
        content_type: "application/octet-stream",
        data: tgz.toString("base64"),
        length: bytes,
      },
    },
  }
  if (name.startsWith("@")) body.access = "public"
  const encoded = name.startsWith("@") ? name.replace("/", "%2f") : encodeURIComponent(name)
  const res = await fetch(`${base}/${encoded}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
      "npm-command": "publish",
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    let why = text.slice(0, 1000)
    try {
      const j = JSON.parse(text)
      why = j.error || j.reason || why
    } catch {}
    if (res.status === 401 || res.status === 403) {
      throw new Error(`npm registry rejected the publish (${res.status}): ${why}. Check that NPM_TOKEN has publish permission.`)
    }
    if (res.status === 409) throw new Error(`npm registry says ${name}@${version} already exists: ${why}`)
    throw new Error(`npm publish failed (${res.status}): ${why}`)
  }
  return { name, version, files: files.length, bytes, shasum, integrity, tarballUrl }
}

// ---------------------------------------------------------------- publish steps

function parseRepoField(pkg: any): { owner?: string; repo?: string } {
  try {
    const raw = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url
    if (!raw) return {}
    const m = String(raw).match(/github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?$/)
    if (m) return { owner: m[1], repo: m[2] }
  } catch {}
  return {}
}

async function ensureRepo(token: string, owner: string, login: string, repo: string, pkg: any, isPrivate: boolean) {
  const existing = await ghMaybe404(ghApi(token, "GET", `/repos/${owner}/${repo}`))
  if (existing) return { repo: existing, created: false }
  const body: any = {
    name: repo,
    description: pkg.description || "",
    private: !!isPrivate,
    has_issues: true,
    has_wiki: false,
    auto_init: false,
  }
  if (pkg.homepage) body.homepage = pkg.homepage
  let created: any
  if (owner.toLowerCase() !== String(login || "").toLowerCase()) {
    created = await ghApi(token, "POST", `/orgs/${owner}/repos`, body)
  } else {
    created = await ghApi(token, "POST", `/user/repos`, body)
  }
  return { repo: created, created: true }
}

async function pushFiles(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  dir: string,
  message: string,
  author: { name: string; email: string },
) {
  const { files } = collectFiles_to_upload(dir)
  const uploadBlob = async (rel: string) => {
    const buf = readFileSync(path.join(dir, rel))
    const blob = await ghApi(token, "POST", `/repos/${owner}/${repo}/git/blobs`, {
      content: buf.toString("base64"),
      encoding: "base64",
    })
    return { path: rel, mode: "100644", type: "blob", sha: blob.sha }
  }
  let parentSha: string | null = null
  let parentTreeSha: string | null = null
  try {
    const ref = await ghMaybe404(ghApi(token, "GET", `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`))
    if (ref?.object?.sha) {
      parentSha = ref.object.sha
      const parentCommit = await ghApi(token, "GET", `/repos/${owner}/${repo}/git/commits/${parentSha}`)
      parentTreeSha = parentCommit?.tree?.sha || null
    }
  } catch (err: any) {
    if (err?.status !== 404 && err?.status !== 409) throw err
  }

  // Empty repository: the Git Data API refuses to create blobs (409 "Git Repository is empty").
  // Seed the first commit through the Contents API, then push the remaining files with the Git Data API.
  if (!parentSha && files.length > 0) {
    const firstRel = files.includes("package.json") ? "package.json" : files[0]
    const firstBuf = readFileSync(path.join(dir, firstRel))
    const putPath = firstRel.split("/").map(encodeURIComponent).join("/")
    const put = await ghApi(token, "PUT", `/repos/${owner}/${repo}/contents/${putPath}`, {
      message,
      content: firstBuf.toString("base64"),
    })
    const initSha = put?.commit?.sha
    if (!initSha) throw new Error("GitHub Contents API returned no commit while creating the first file")
    const initCommit = await ghApi(token, "GET", `/repos/${owner}/${repo}/git/commits/${initSha}`)
    parentSha = initSha
    parentTreeSha = initCommit?.tree?.sha || put?.commit?.tree?.sha || null
    const remaining = files.filter((f) => f !== firstRel)
    if (!remaining.length) {
      return { files: files.length, unchanged: false, sha: parentSha, url: `https://github.com/${owner}/${repo}/commit/${parentSha}` }
    }
    const entries: any[] = []
    for (const rel of remaining) entries.push(await uploadBlob(rel))
    const treeBody: any = { tree: entries }
    if (parentTreeSha) treeBody.base_tree = parentTreeSha
    const tree = await ghApi(token, "POST", `/repos/${owner}/${repo}/git/trees`, treeBody)
    const commit = await ghApi(token, "POST", `/repos/${owner}/${repo}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [parentSha],
      author,
      committer: author,
    })
    await ghApi(token, "PATCH", `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      sha: commit.sha,
      force: false,
    })
    return { files: files.length, unchanged: false, sha: commit.sha, url: `https://github.com/${owner}/${repo}/commit/${commit.sha}` }
  }

  const treeEntries: any[] = []
  for (const rel of files) treeEntries.push(await uploadBlob(rel))
  const tree = await ghApi(token, "POST", `/repos/${owner}/${repo}/git/trees`, { tree: treeEntries })
  if (parentSha && parentTreeSha === tree.sha) {
    return { files: files.length, unchanged: true, sha: parentSha, url: `https://github.com/${owner}/${repo}/commit/${parentSha}` }
  }
  const commit = await ghApi(token, "POST", `/repos/${owner}/${repo}/git/commits`, {
    message,
    tree: tree.sha,
    parents: parentSha ? [parentSha] : [],
    author,
    committer: author,
  })
  if (parentSha) {
    await ghApi(token, "PATCH", `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      sha: commit.sha,
      force: false,
    })
  } else {
    await ghApi(token, "POST", `/repos/${owner}/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: commit.sha,
    })
  }
  return { files: files.length, unchanged: false, sha: commit.sha, url: `https://github.com/${owner}/${repo}/commit/${commit.sha}` }
}

async function createRelease(
  token: string,
  owner: string,
  repo: string,
  tag: string,
  commitSha: string,
  name: string,
  notes: string,
) {
  const existingTag = await ghMaybe404(ghApi(token, "GET", `/repos/${owner}/${repo}/git/ref/tags/${encodeURIComponent(tag)}`))
  if (!existingTag) {
    try {
      await ghApi(token, "POST", `/repos/${owner}/${repo}/git/refs`, { ref: `refs/tags/${tag}`, sha: commitSha })
    } catch (err: any) {
      if (err?.status !== 422) throw err
    }
  }
  const existingRelease = await ghMaybe404(ghApi(token, "GET", `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`))
  if (existingRelease) return { html_url: existingRelease.html_url, existing: true }
  const release = await ghApi(token, "POST", `/repos/${owner}/${repo}/releases`, {
    tag_name: tag,
    target_commitish: commitSha,
    name: `${name} ${tag}`,
    body: notes,
    draft: false,
    prerelease: false,
  })
  return { html_url: release.html_url, existing: false }
}

async function opendockSubmit(name: string, baseUrl: string) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/submissions`
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ package: name }),
  })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  return { ok: res.ok, status: res.status, data, text: text.slice(0, 800) }
}

// ---------------------------------------------------------------- tools logic

async function buildPreflight(dir: string, pkg: any, options: Record<string, unknown>, args: any) {
  const ghAuth = readGithubAuth(options)
  const npmAuth = readNpmAuth(options)
  const warnings: string[] = []
  const problems: string[] = []
  if (!pkg.name) problems.push("package.json: missing name")
  else if (!NPM_NAME_RE.test(pkg.name)) problems.push(`package.json: invalid npm name ${pkg.name} (must be lowercase)`)
  if (!pkg.version) problems.push("package.json: missing version")
  else if (!isSemver(pkg.version)) problems.push(`package.json: invalid semver version ${pkg.version}`)
  if (pkg.private === true) problems.push("package.json: `private` is true — npm will refuse to publish")
  const kw = Array.isArray(pkg.keywords) ? pkg.keywords : []
  if (!kw.includes("opencode-plugin")) problems.push("package.json: missing keyword `opencode-plugin` (needed for OpenDock auto-indexing)")
  if (!pkg.description) warnings.push("package.json: missing description")
  if (!pkg.license) warnings.push("package.json: missing license")
  if (!pkg.repository) warnings.push("package.json: missing repository")
  if (!hasRootFile(dir, /^readme(\.|$)/i)) warnings.push("missing README")
  if (!hasRootFile(dir, /^(licen[cs]e|copying)(\.|$)/i)) warnings.push("missing LICENSE")
  const exportsField = pkg.exports
  let entryOk = true
  if (exportsField && typeof exportsField === "object") {
    const dot = exportsField["."] ?? exportsField.import ?? exportsField.default
    const target = typeof dot === "string" ? dot : dot?.import || dot?.default
    if (typeof target === "string" && !existsSync(path.join(dir, target))) {
      entryOk = false
      problems.push(`exports target does not exist: ${target}`)
    }
  } else if (typeof pkg.main === "string" && !existsSync(path.join(dir, pkg.main))) {
    entryOk = false
    problems.push(`main file does not exist: ${pkg.main}`)
  }
  if (!ghAuth.token) warnings.push("GitHub token not configured (set GITHUB_TOKEN/GH_TOKEN or log in with gh)")
  if (!npmAuth.token) warnings.push("npm token not configured (set NPM_TOKEN/NODE_AUTH_TOKEN or add _authToken to ~/.npmrc)")
  if (!existsSync(path.join(dir, ".github/workflows/publish.yml"))) warnings.push("no .github/workflows/publish.yml (githubauto_prepare can create one)")
  const fromRepo = parseRepoField(pkg)
  const owner = args?.owner || options.owner || fromRepo.owner
  const repo = args?.repo || options.repo || fromRepo.repo || (pkg.name ? slugRepoName(pkg.name) : "")
  const version = args?.version || pkg.version
  let npmExists: boolean | null = null
  if (pkg.name && version) npmExists = await npmVersionExists(pkg.name, version, registryBase(options))
  if (npmExists === true) problems.push(`npm already has ${pkg.name}@${version}; bump version before publishing`)
  return { ghAuth, npmAuth, warnings, problems, owner, repo, version, npmExists }
}

async function checkText(dir: string, options: Record<string, unknown>) {
  const pkg = readPkg(dir)
  const pre = await buildPreflight(dir, pkg, options, {})
  const upload = collectFiles_to_upload(dir).files.length
  const packFiles = selectPackFiles(dir, pkg).length
  const lines: string[] = []
  lines.push(`Plugin directory: ${dir}`)
  lines.push(`Package: ${pkg.name || "(missing)"}@${pkg.version || "(missing)"}`)
  lines.push("")
  lines.push("Checks:")
  lines.push(`- GitHub token: ${pre.ghAuth.token ? `yes (${pre.ghAuth.source})` : "MISSING"}`)
  lines.push(`- npm token: ${pre.npmAuth.token ? `yes (${pre.npmAuth.source})` : "MISSING"}`)
  lines.push(`- npm ${pkg.name}@${pre.version}: ${pre.npmExists === true ? "ALREADY PUBLISHED (bump version)" : pre.npmExists === false ? "available" : "unknown (registry unreachable)"}`)
  lines.push(`- files to upload to GitHub: ${upload}`)
  lines.push(`- files in npm tarball: ${packFiles}`)
  lines.push(`- .github/workflows/publish.yml: ${existsSync(path.join(dir, ".github/workflows/publish.yml")) ? "present" : "missing"}`)
  if (pre.owner) lines.push(`- planned GitHub repo: ${pre.owner}/${pre.repo}`)
  lines.push("")
  if (pre.problems.length) {
    lines.push("Problems (must fix / githubauto_prepare can fix most):")
    for (const p of pre.problems) lines.push(`- ${p}`)
  } else lines.push("No blocking problems found.")
  if (pre.warnings.length) {
    lines.push("")
    lines.push("Warnings:")
    for (const w of pre.warnings) lines.push(`- ${w}`)
  }
  lines.push("")
  lines.push("Next: githubauto_prepare (optional) then githubauto_publish (use dryRun: true to preview).")
  return lines.join("\n")
}

async function prepareTool(dir: string, pkg: any, options: Record<string, unknown>, args: any) {
  const ghAuth = readGithubAuth(options)
  let login = ""
  if (ghAuth.token) {
    try {
      login = (await ghApi(ghAuth.token, "GET", "/user")).login
    } catch (err) {
      // keep going; prepare does not require the token
    }
  }
  const fromRepo = parseRepoField(pkg)
  const owner = args.owner || options.owner || fromRepo.owner || login || ""
  const repo = args.repo || options.repo || fromRepo.repo || (pkg.name ? slugRepoName(pkg.name) : "")
  const prep = prepareRequest(dir, pkg, {
    owner,
    repo,
    license: args.license || (typeof options.license === "string" ? options.license : undefined),
    version: args.version,
    workflow: (args.workflow !== undefined ? args.workflow !== false : true) && options.workflow !== false,
  })
  await applyWrites(dir, prep.writes)
  const lines: string[] = []
  lines.push(`Prepared ${dir}`)
  if (prep.notes.length) {
    lines.push("Changes:")
    for (const n of prep.notes) lines.push(`- ${n}`)
  } else lines.push("Nothing to change; project is already prepared.")
  if (prep.warnings.length) {
    lines.push("Warnings:")
    for (const w of prep.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}

async function publishTool(dir: string, options: Record<string, unknown>, args: any) {
  const pkgOriginal = readPkg(dir)
  const dryRun = args.dryRun === true
  const pushCode = args.pushCode !== false
  const createRepo = (args.createRepo !== undefined ? args.createRepo !== false : options.createRepo !== false) && pushCode
  const npmPublish = args.npmPublish !== undefined ? args.npmPublish !== false : options.npmPublish !== false
  const createReleaseFlag = args.createRelease !== undefined ? args.createRelease !== false : options.createRelease !== false
  const submitOpenDock = args.submitOpenDock !== undefined ? args.submitOpenDock !== false : options.opendockSubmit !== false
  const doWorkflow = (args.workflow !== undefined ? args.workflow !== false : true) && options.workflow !== false
  const visibility = args.visibility || (typeof options.visibility === "string" ? options.visibility : "public")
  const isPrivate = visibility === "private"
  const registry = registryBase(options)
  const odUrl = typeof options.opendockUrl === "string" && options.opendockUrl.trim() ? options.opendockUrl.trim() : DEFAULT_OPENDOCK

  const ghAuth = readGithubAuth(options)
  const npmAuth = readNpmAuth(options)
  if (!dryRun && (pushCode || createReleaseFlag) && !ghAuth.token) {
    throw new Error("GitHub token missing. Set options.githubToken in the githubauto plugin entry, or GITHUB_TOKEN/GH_TOKEN, or log in with gh CLI.")
  }
  if (!dryRun && npmPublish && !npmAuth.token) {
    throw new Error("npm token missing. Set options.npmToken in the githubauto plugin entry, or NPM_TOKEN/NODE_AUTH_TOKEN, or add _authToken to ~/.npmrc.")
  }

  let login = ""
  if (ghAuth.token) {
    try {
      login = (await ghApi(ghAuth.token, "GET", "/user")).login
    } catch (err) {
      if (dryRun) login = ""
      else throw new Error(`GitHub token check failed: ${msg(err)}`)
    }
  }
  const fromRepo = parseRepoField(pkgOriginal)
  const ownerRaw = args.owner || options.owner || fromRepo.owner || login
  const owner = ownerRaw || (dryRun ? "<github-owner>" : "")
  const repo = args.repo || options.repo || fromRepo.repo || (pkgOriginal.name ? slugRepoName(pkgOriginal.name) : "")
  if (pushCode && !owner) throw new Error("Cannot determine GitHub owner. Pass owner or configure a valid GitHub token.")

  const versionForPrepare = args.version || pkgOriginal.version
  const precheck = await npmVersionExists(pkgOriginal.name, versionForPrepare, registry)
  if (precheck === true && npmPublish) {
    throw new Error(`npm already has ${pkgOriginal.name}@${versionForPrepare}. Bump package.json version (or pass version) before publishing.`)
  }

  const prep = prepareRequest(dir, pkgOriginal, {
    owner,
    repo,
    license: args.license || (typeof options.license === "string" ? options.license : undefined),
    version: args.version,
    workflow: doWorkflow,
  })
  const pkg = prep.pkg
  const newVersion = pkg.version
  const tagPrefix = typeof options.tagPrefix === "string" ? options.tagPrefix : "v"
  const tag = args.tag || `${tagPrefix}${newVersion}`
  const commitMessage = args.message || `Release ${pkg.name} ${tag}`

  const extra = dryRun ? prep.writes : {}
  const uploadPlan = collectFiles_to_upload(dir, extra)
  const pack = createTarballForPublish(dir, pkg, extra)

  const out: string[] = []
  if (dryRun) {
    out.push(`Dry run for ${pkg.name}@${newVersion} in ${dir}`)
    out.push("")
    out.push("Planned local changes:")
    if (prep.notes.length) for (const n of prep.notes) out.push(`- ${n}`)
    else out.push("- none")
    for (const w of prep.warnings) out.push(`- warning: ${w}`)
    out.push("")
    out.push("Planned steps:")
    if (pushCode) {
      out.push(`- GitHub: ${createRepo ? "create or reuse" : "push to"} ${owner}/${repo} (branch ${args.branch || options.branch || "default"}, ${visibility})`)
      out.push(`  token: ${ghAuth.source || "missing"}`)
      out.push(`  files: ${uploadPlan.files.length}${doWorkflow && !existsSync(path.join(dir, ".github/workflows/publish.yml")) ? " (includes new workflow)" : ""}`)
    } else out.push("- GitHub push: skipped")
    if (npmPublish) {
      out.push(`- npm: publish ${pkg.name}@${newVersion} to ${registry}`)
      out.push(`  token: ${npmAuth.source || "missing"}`)
      out.push(`  tarball: ${pack.files.length} files, ${pack.bytes} bytes, sha1 ${pack.shasum}`)
    } else out.push("- npm publish: skipped (rely on GitHub Actions tag workflow)")
    if (createReleaseFlag) out.push(`- GitHub Release: tag ${tag}`)
    if (submitOpenDock) out.push(`- OpenDock: submit ${pkg.name} to ${odUrl}`)
    out.push("")
    out.push("No changes were made and nothing was published.")
    return out.join("\n")
  }

  // Apply local preparation
  const stageLog: string[] = []
  if (Object.keys(prep.writes).length) {
    await applyWrites(dir, prep.writes)
    for (const n of prep.notes) stageLog.push(n)
  }
  const updatedPkg = readPkg(dir)

  const result: any = { pkg: updatedPkg, owner, repo, tag }

  if (pushCode) {
    let repoInfo: any
    try {
      if (createRepo) {
        const r = await ensureRepo(ghAuth.token, owner, login, repo, updatedPkg, isPrivate)
        repoInfo = r.repo
        result.repoCreated = r.created
      } else {
        repoInfo = await ghApi(ghAuth.token, "GET", `/repos/${owner}/${repo}`)
      }
    } catch (err) {
      throw new Error(`GitHub repo step failed: ${msg(err)}`)
    }
    const branch = args.branch || (typeof options.branch === "string" && options.branch) || repoInfo.default_branch || "main"
    result.branch = branch
    try {
      const pushed = await pushFiles(ghAuth.token, owner, repo, branch, dir, commitMessage, {
        name: login || owner,
        email: `${login || owner}@users.noreply.github.com`,
      })
      result.push = pushed
      result.commitSha = pushed.sha
    } catch (err) {
      throw new Error(`GitHub push failed: ${msg(err)}`)
    }
  } else if (createReleaseFlag) {
    // Need the latest commit sha on the default branch for tagging.
    try {
      const repoInfo = await ghApi(ghAuth.token, "GET", `/repos/${owner}/${repo}`)
      const branch = args.branch || (typeof options.branch === "string" && options.branch) || repoInfo.default_branch || "main"
      const commit = await ghApi(ghAuth.token, "GET", `/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`)
      result.commitSha = commit.sha
      result.branch = branch
    } catch (err) {
      throw new Error(`Could not read latest commit for release: ${msg(err)}`)
    }
  }

  if (npmPublish) {
    try {
      result.npm = await publishToNpm(dir, updatedPkg, npmAuth.token, registry)
    } catch (err) {
      throw new Error(`npm publish failed: ${msg(err)}${result.push ? ` (GitHub commit already pushed: ${result.push.url})` : ""}`)
    }
  }

  if (createReleaseFlag && ghAuth.token && result.commitSha) {
    try {
      const notesArg = typeof args.releaseNotes === "string" ? args.releaseNotes : undefined
      const notes =
        notesArg ||
        `${updatedPkg.name} ${tag}\n\n${updatedPkg.description || ""}\n\nFiles: ${pack.files.length} in npm tarball.`
      result.release = await createRelease(ghAuth.token, owner, repo, tag, result.commitSha, updatedPkg.name, notes)
    } catch (err) {
      result.releaseError = msg(err)
    }
  }

  if (submitOpenDock) {
    // If npm publish was delegated to the tag-triggered Actions workflow, wait briefly for the registry.
    if (!npmPublish) {
      for (let i = 0; i < 18; i++) {
        const exists = await npmVersionExists(updatedPkg.name, updatedPkg.version, registry)
        if (exists) break
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
    try {
      const od = await opendockSubmit(updatedPkg.name, odUrl)
      result.opendock = od
    } catch (err) {
      result.opendockError = msg(err)
    }
  }

  // Summary
  out.push(`Published ${updatedPkg.name}@${updatedPkg.version}`)
  out.push(`Directory: ${dir}`)
  if (prep.notes.length) {
    out.push("")
    out.push("Prepared:")
    for (const n of prep.notes) out.push(`- ${n}`)
  }
  out.push("")
  out.push("Results:")
  if (result.push) {
    out.push(`- GitHub repo: https://github.com/${owner}/${repo}${result.repoCreated ? " (created)" : ""}`)
    out.push(`- GitHub push: ${result.push.unchanged ? "already up to date" : `committed ${result.push.files} files`} — ${result.push.url}`)
  } else if (!pushCode) out.push("- GitHub push: skipped")
  if (result.npm) out.push(`- npm: ${result.npm.name}@${result.npm.version} published (${result.npm.files} files, ${result.npm.bytes} bytes)`)
  else out.push("- npm publish: delegated to GitHub Actions tag workflow (wait for workflow to finish)")
  if (result.release) out.push(`- GitHub Release: ${result.release.html_url}${result.release.existing ? " (already existed)" : ""}`)
  else if (result.releaseError) out.push(`- GitHub Release: warning: ${result.releaseError}`)
  if (result.opendock) {
    const d = result.opendock
    out.push(`- OpenDock submit: HTTP ${d.status}${d.ok ? " accepted" : " failed"}${d.text ? ` — ${d.text.replace(/\s+/g, " ").slice(0, 300)}` : ""}`)
  } else if (result.opendockError) out.push(`- OpenDock submit: warning: ${result.opendockError}`)
  else out.push("- OpenDock submit: skipped")
  out.push("")
  out.push("Tips:")
  out.push("- OpenDock indexes npm packages with keyword `opencode-plugin` on its next daily refresh even if the immediate submit fails.")
  out.push("- Future releases: bump version, commit and push a `v*` tag; .github/workflows/publish.yml publishes npm (needs repo secret NPM_TOKEN) and creates the GitHub Release.")
  return out.join("\n")
}

// ---------------------------------------------------------------- plugin

export default Plugin.define({
  id: "githubauto",
  async setup(ctx) {
    const options = ((ctx.options ?? {}) as Record<string, unknown>) || {}
    const workspace = ctx.location?.directory || process.cwd()
    const fail = (err: unknown) => ({ content: `Error: ${msg(err)}` })
    const dirArg = {
      directory: {
        type: "string",
        description: "Plugin project directory (absolute, ~ or relative to the workspace). Defaults to the current workspace directory.",
      },
    }

    const settingsStatus = () => {
      const saved = readSavedSettings()
      const gh = readGithubAuth(options)
      const npm = readNpmAuth(options)
      return {
        github: {
          configured: !!gh.token,
          masked: gh.token ? maskToken(gh.token) : "",
          source: gh.source,
          saved: !!saved.githubToken,
        },
        npm: {
          configured: !!npm.token,
          masked: npm.token ? maskToken(npm.token) : "",
          source: npm.source,
          saved: !!saved.npmToken,
        },
      }
    }
    const validateEffective = async (overrides: { githubToken?: string; npmToken?: string } = {}) => {
      const ghToken = overrides.githubToken ? overrides.githubToken.trim() : readGithubAuth(options).token
      const npmToken = overrides.npmToken ? overrides.npmToken.trim() : readNpmAuth(options).token
      const [github, npm] = await Promise.all([
        validateGithubToken(ghToken),
        validateNpmToken(npmToken, registryBase(options)),
      ])
      return { github, npm }
    }

    await ctx.rpc.register(GithubautoRpc, {
      getSettings: async () => ({ ok: true, settings: settingsStatus() }),
      validateTokens: async (input) => {
        const inp = (input || {}) as { githubToken?: string; npmToken?: string }
        return { ok: true, validation: await validateEffective({ githubToken: inp.githubToken, npmToken: inp.npmToken }) }
      },
      saveSettings: async (input) => {
        try {
          const inp = (input || {}) as {
            githubToken?: string
            npmToken?: string
            clearGithubToken?: boolean
            clearNpmToken?: boolean
          }
          const next = { ...readSavedSettings() }
          if (typeof inp.githubToken === "string" && inp.githubToken.trim()) next.githubToken = inp.githubToken.trim()
          if (inp.clearGithubToken === true) delete next.githubToken
          if (typeof inp.npmToken === "string" && inp.npmToken.trim()) next.npmToken = inp.npmToken.trim()
          if (inp.clearNpmToken === true) delete next.npmToken
          await writeSavedSettings(next)
          const validation = await validateEffective()
          return { ok: true, settings: settingsStatus(), validation }
        } catch (err) {
          return { ok: false, message: msg(err), settings: settingsStatus() }
        }
      },
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "githubauto",
        description:
          "GitHubAuto: publish OpenCode plugins to GitHub, npm and OpenDock — validate, prepare release files, push code, publish npm, create GitHub Release and submit to OpenDock.",
      })

      editor.add({
        name: "check",
        description:
          "Inspect an OpenCode plugin project for release readiness (package.json fields, opencode-plugin keyword, README, LICENSE, workflow, npm version availability, GitHub/npm tokens) without changing anything.",
        input: { type: "object", properties: { ...dirArg }, additionalProperties: false },
        options: { namespace: "githubauto", codemode: true },
        execute: async (input) => {
          try {
            const dir = resolvePluginDir((input as any)?.directory, workspace)
            return { content: await checkText(dir, options) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "prepare",
        description:
          "Make a plugin project ready to publish: remove `private`, add keyword `opencode-plugin`, add description/license/repository/homepage/bugs/engines, create README/LICENSE/.gitignore and a GitHub Actions workflow for tag-based npm publishing. Safe to run repeatedly.",
        input: {
          type: "object",
          properties: {
            ...dirArg,
            owner: { type: "string", description: "GitHub user or organization for repository/homepage/bugs fields (detected from token if omitted)." },
            repo: { type: "string", description: "GitHub repository name (defaults to package name without scope)." },
            license: { type: "string", description: "SPDX license id to use when package.json has none (default MIT)." },
            version: { type: "string", description: "Optional version to set in package.json." },
            workflow: { type: "boolean", description: "Create .github/workflows/publish.yml when missing (default true)." },
          },
          additionalProperties: false,
        },
        options: { namespace: "githubauto", codemode: true },
        execute: async (input) => {
          try {
            const args = (input as any) || {}
            const dir = resolvePluginDir(args.directory, workspace)
            return { content: await prepareTool(dir, readPkg(dir), options, args) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "publish",
        description:
          "One-click publish an OpenCode plugin: prepares release files, pushes the source to GitHub (creating the repo if needed via GitHub API), publishes the package to npm, creates a tagged GitHub Release and submits the npm package to OpenDock. Requires a GitHub token (GITHUB_TOKEN/GH_TOKEN/env/gh) and an npm token (NPM_TOKEN/NODE_AUTH_TOKEN/~/.npmrc). Use dryRun: true to preview without changing anything.",
        input: {
          type: "object",
          properties: {
            ...dirArg,
            owner: { type: "string", description: "GitHub user/org (defaults to token user or package.json repository)." },
            repo: { type: "string", description: "GitHub repo name (defaults to package name without scope)." },
            branch: { type: "string", description: "Target branch (defaults to the repo's default branch)." },
            visibility: { type: "string", enum: ["public", "private"], description: "Visibility for a newly created repo (default public)." },
            version: { type: "string", description: "Optional version to set before publishing." },
            tag: { type: "string", description: "Release tag (default v<version>)." },
            message: { type: "string", description: "Commit message." },
            releaseNotes: { type: "string", description: "GitHub Release body." },
            license: { type: "string", description: "SPDX license id when package.json has none (default MIT)." },
            workflow: { type: "boolean", description: "Ensure the tag-based publish workflow exists (default true)." },
            createRepo: { type: "boolean", description: "Create the GitHub repo if it does not exist (default true)." },
            pushCode: { type: "boolean", description: "Push source to GitHub (default true)." },
            npmPublish: { type: "boolean", description: "Publish to npm from here (default true). Set false to let the GitHub Actions tag workflow publish instead." },
            createRelease: { type: "boolean", description: "Create tag and GitHub Release (default true)." },
            submitOpenDock: { type: "boolean", description: "Submit the npm package to OpenDock (default true)." },
            dryRun: { type: "boolean", description: "Preview changes and planned steps without writing or publishing." },
          },
          additionalProperties: false,
        },
        options: { namespace: "githubauto", codemode: true },
        execute: async (input, context) => {
          try {
            const args = (input as any) || {}
            const dir = resolvePluginDir(args.directory, workspace)
            progress(context, "Publishing plugin")
            return { content: await publishTool(dir, options, args) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "opendock_submit",
        description:
          "Submit an already-published npm package name to OpenDock (https://www.opendock.net/submit). No account needed; packages with keyword opencode-plugin are also indexed on the next daily refresh.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Published npm package name, e.g. opencode-devroot." },
            url: { type: "string", description: "Optional OpenDock base URL (default https://www.opendock.net)." },
          },
          required: ["name"],
          additionalProperties: false,
        },
        options: { namespace: "githubauto", codemode: true },
        execute: async (input) => {
          try {
            const args = (input as any) || {}
            const name = String(args.name || "").trim()
            if (!name) throw new Error("name is required")
            const baseUrl = args.url || (typeof options.opendockUrl === "string" ? options.opendockUrl : DEFAULT_OPENDOCK)
            const res = await opendockSubmit(name, baseUrl)
            if (res.ok) {
              return { content: `Submitted ${name} to ${baseUrl}: HTTP ${res.status}${res.text ? ` — ${res.text.slice(0, 500)}` : ""}` }
            }
            return { content: `OpenDock submit for ${name} returned HTTP ${res.status}: ${res.text.slice(0, 500) || "(no body)"}` }
          } catch (err) {
            return fail(err)
          }
        },
      })
    })
  },
})

function progress(context: any, status: string) {
  try {
    const p = context?.progress?.({ status })
    if (p && typeof p.catch === "function") p.catch(() => {})
  } catch {}
}
