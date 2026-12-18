# opencode-githubauto (GitHubAuto)

One-click publishing for OpenCode plugins: push source to GitHub, publish to npm, create a tagged GitHub Release and submit the package to OpenDock.

## Install

```bash
opencode plugin add opencode-githubauto
```

Or add it to the `plugins` array in `opencode.json(c)`:

```json
{
  "plugins": ["opencode-githubauto"]
}
```

## Configure

Tokens can be entered in **Settings › Plugins › GitHubAuto** (GitHub Token and npm Token rows, each with save, re-validate and clear). Tokens saved there are stored in `~/.local/share/opencode/githubauto/settings.json` and masked in the UI. Environment variables `GITHUB_TOKEN`/`GH_TOKEN` and `NPM_TOKEN`/`NODE_AUTH_TOKEN`, `~/.config/gh/hosts.yml` and `~/.npmrc` are used as fallbacks.

Plugin options (all optional):

```json
{
  "package": "opencode-githubauto",
  "options": {
    "githubToken": "",
    "npmToken": "",
    "owner": "",
    "repo": "",
    "branch": "",
    "visibility": "public",
    "license": "MIT",
    "tagPrefix": "v",
    "npmRegistry": "https://registry.npmjs.org",
    "opendockUrl": "https://www.opendock.net",
    "npmPublish": true,
    "opendockSubmit": true,
    "createRepo": true,
    "createRelease": true,
    "workflow": true
  }
}
```

- **GitHub token**: classic token needs `repo` + `workflow` scopes; fine-grained needs Contents, Workflows and Administration write access.
- **npm token**: classic Automation/Publish token, or a granular token allowed to publish packages.

## Tools

| Tool | Purpose |
|---|---|
| `githubauto_check` | Inspect a plugin project for release readiness |
| `githubauto_prepare` | Fix package.json, add keyword `opencode-plugin`, README/LICENSE/.gitignore and the tag-based GitHub Actions workflow |
| `githubauto_publish` | Prepare, create/push GitHub repo, publish npm package, create tag/Release, submit to OpenDock |
| `githubauto_opendock_submit` | Submit an already published npm package to OpenDock |

`githubauto_publish` supports `dryRun: true` and per-step switches (`pushCode`, `npmPublish`, `createRelease`, `submitOpenDock`). No local `git` or `npm` CLI is required: GitHub and npm are called through their HTTP APIs.

## Future releases

After the first publish, bump `version`, push a `v*` tag, and `.github/workflows/publish.yml` publishes to npm (add repository secret `NPM_TOKEN`) and creates the GitHub Release. Or simply run `githubauto_publish` again.

## License

MIT
