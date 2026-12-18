const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

function parsePayload(res) {
  if (!res) return null
  let body = res.json
  if (typeof body === "string") {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  if (body && typeof body === "object" && body.output && typeof body.output === "object") return body.output
  return body && typeof body === "object" ? body : null
}

function responseError(res, fallback) {
  const body = parsePayload(res)
  if (body && typeof body.message === "string" && body.message) return body.message
  if (body && body.error) {
    if (typeof body.error === "string") return body.error
    if (typeof body.error.message === "string") return body.error.message
  }
  if (res && res.error) {
    if (typeof res.error === "string") return res.error
    if (typeof res.error.message === "string") return res.error.message
  }
  if (res && typeof res.status === "number") return `${fallback}（HTTP ${res.status}）`
  return fallback
}

function emptyState() {
  return { configured: false, masked: "", source: "", saved: false, busy: false, ok: null, message: "" }
}

function applyStatus(target, s) {
  if (!s) return
  target.configured = !!s.configured
  target.masked = s.masked || ""
  target.source = s.source || ""
  target.saved = !!s.saved
}

function statusLine(target) {
  if (target.busy) return target.message || "验证中…"
  if (target.message) return target.message
  if (target.configured) return `已配置：${target.masked}（来源：${target.source}）`
  return "未配置"
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const ghEditor = ctx.CreateEditor("")
  const npmEditor = ctx.CreateEditor("")
  ghEditor.Changed.Connect(() => changed.Fire())
  npmEditor.Changed.Connect(() => changed.Fire())

  const state = {
    loading: true,
    github: emptyState(),
    npm: emptyState(),
  }

  async function refresh() {
    try {
      const res = await Server.RpcAsync("githubauto", "getSettings", {})
      const data = parsePayload(res)
      if (res && res.ok && data && data.settings) {
        applyStatus(state.github, data.settings.github)
        applyStatus(state.npm, data.settings.npm)
      } else if (state.loading) {
        state.github.message = responseError(res, "无法读取当前 Token 设置")
        state.npm.message = state.github.message
      }
    } catch (err) {
      if (state.loading) {
        state.github.message = `无法读取当前 Token 设置：${(err && err.message) || err}`
        state.npm.message = state.github.message
      }
    }
    state.loading = false
    changed.Fire()
  }

  async function saveAndValidate(kind) {
    const target = kind === "github" ? state.github : state.npm
    const editor = kind === "github" ? ghEditor : npmEditor
    const label = kind === "github" ? "GitHub Token" : "npm Token"
    const text = editor.Text().trim()
    if (target.busy) return
    if (!text && !target.configured) {
      target.ok = false
      target.message = `请输入 ${label}`
      changed.Fire()
      return
    }
    target.busy = true
    target.ok = null
    target.message = "验证中…"
    changed.Fire()
    try {
      if (text) {
        const input = kind === "github" ? { githubToken: text } : { npmToken: text }
        const res = await Server.RpcAsync("githubauto", "saveSettings", input)
        const data = parsePayload(res)
        if (!res || !res.ok || !data || !data.ok) throw new Error((data && data.message) || responseError(res, "保存失败"))
        applyStatus(state.github, data.settings && data.settings.github)
        applyStatus(state.npm, data.settings && data.settings.npm)
        editor.SetText("")
        const v = data.validation && data.validation[kind]
        target.ok = !!(v && v.ok)
        target.message = (v && v.message) || (target.ok ? "验证通过" : "验证失败")
      } else {
        const res = await Server.RpcAsync("githubauto", "validateTokens", {})
        const data = parsePayload(res)
        if (!res || !res.ok || !data) throw new Error(responseError(res, "验证失败"))
        const v = data.validation && data.validation[kind]
        target.ok = !!(v && v.ok)
        target.message = (v && v.message) || (target.ok ? "验证通过" : "验证失败")
      }
      if (target.ok) Toast.Success(`${label} 验证通过`, target.message)
      else Toast.Error(`${label} 验证未通过`, target.message)
    } catch (err) {
      target.ok = false
      target.message = String((err && err.message) || err)
      Toast.Error(`${label} 保存/验证失败`, target.message)
    } finally {
      target.busy = false
      changed.Fire()
    }
  }

  async function clearToken(kind) {
    const target = kind === "github" ? state.github : state.npm
    const editor = kind === "github" ? ghEditor : npmEditor
    const label = kind === "github" ? "GitHub Token" : "npm Token"
    if (target.busy) return
    target.busy = true
    target.ok = null
    target.message = "清除中…"
    changed.Fire()
    try {
      const input = kind === "github" ? { clearGithubToken: true } : { clearNpmToken: true }
      const res = await Server.RpcAsync("githubauto", "saveSettings", input)
      const data = parsePayload(res)
      if (!res || !res.ok || !data || !data.ok) throw new Error((data && data.message) || responseError(res, "清除失败"))
      applyStatus(state.github, data.settings && data.settings.github)
      applyStatus(state.npm, data.settings && data.settings.npm)
      editor.SetText("")
      target.ok = null
      target.message = target.configured
        ? `已清除设置页保存的 ${label}；当前仍使用：${target.source}`
        : `已清除保存的 ${label}`
      Toast.Success(`已清除 ${label}`, target.message)
    } catch (err) {
      target.ok = false
      target.message = String((err && err.message) || err)
      Toast.Error(`清除 ${label} 失败`, target.message)
    } finally {
      target.busy = false
      changed.Fire()
    }
  }

  function renderTokenRow(view, kind, editor, placeholder) {
    const target = state[kind]
    const version = `${changed.Version()}:${editor.Version()}`
    return view.Memo(`githubauto-${kind}-row`, version, () => {
      const text = editor.Text()
      const busy = target.busy
      const controls = [
        ui.field({
          key: "input",
          editor,
          placeholder: target.configured ? `已保存 ${target.masked}，输入新 Token 可替换` : placeholder,
          secure: true,
          size: "small",
          w: 300,
          mono: true,
          disabled: busy,
          clearable: text.length > 0 && !busy,
          onSubmit: view.Handler(() => saveAndValidate(kind)),
        }),
        ui.button({
          key: "save",
          text: busy ? "验证中…" : target.configured && !text ? "重新验证" : "保存并验证",
          size: "small",
          variant: "primary",
          loading: busy,
          disabled: busy,
          onPress: view.Handler(() => saveAndValidate(kind)),
        }),
      ]
      if (target.configured) {
        controls.push(
          ui.button({
            key: "clear",
            text: "清除",
            size: "small",
            variant: "ghost",
            disabled: busy,
            onPress: view.Handler(() => clearToken(kind)),
          }),
        )
      }
      return ui.col({ gap: 6 }, [
        ui.row({ gap: 8, align: "center", wrap: true }, controls),
        ui.text(statusLine(target), {
          size: 12,
          color: target.ok === false ? "status-danger" : "text-weak",
        }),
      ])
    })
  }

  ctx.AddSetting({
    id: "githubauto-github-token",
    title: "GitHub Token",
    description: "用于创建 GitHub 仓库、推送代码和发布 Release；classic Token 需要 repo 和 workflow 权限",
    keywords: "githubauto github token ghp pat publish 发布 github 令牌",
    render: (view) => renderTokenRow(view, "github", ghEditor, "ghp_… 或 github_pat_…"),
  })

  ctx.AddSetting({
    id: "githubauto-npm-token",
    title: "npm Token",
    description: "用于 npm publish，并通过 npm registry whoami 验证；通常填 Classic Automation / Publish Token",
    keywords: "githubauto npm token publish 发布 令牌",
    render: (view) => renderTokenRow(view, "npm", npmEditor, "npm_…"),
  })

  refresh()
})
