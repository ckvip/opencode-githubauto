import { Rpc } from "@opencode/plugin/rpc"

const anyObject = { type: "object" } as const

export const GithubautoRpc = Rpc.define({
  id: "githubauto",
  methods: {
    getSettings: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: anyObject,
    },
    validateTokens: {
      input: {
        type: "object",
        properties: {
          githubToken: { type: "string" },
          npmToken: { type: "string" },
        },
        additionalProperties: false,
      },
      output: anyObject,
    },
    saveSettings: {
      input: {
        type: "object",
        properties: {
          githubToken: { type: "string" },
          npmToken: { type: "string" },
          clearGithubToken: { type: "boolean" },
          clearNpmToken: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: anyObject,
    },
  },
  events: {},
})
