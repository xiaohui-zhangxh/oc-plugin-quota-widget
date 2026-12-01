import { Rpc } from "@opencode/plugin/rpc"

const meter = {
  type: "object",
  properties: {
    percent: { type: "number" },
    limited: { type: "boolean" },
    resetsAt: { type: "number" },
  },
  required: ["percent", "limited", "resetsAt"],
  additionalProperties: false,
}

const meters = {
  type: "object",
  properties: { rolling: meter, weekly: meter, monthly: meter },
  required: ["rolling", "weekly", "monthly"],
  additionalProperties: false,
}

const account = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    active: { type: "boolean" },
    meters: meters,
    error: { type: "string" },
  },
  required: ["id", "label", "active"],
  additionalProperties: false,
}

export const Usage = Rpc.define({
  id: "quota-widget",
  methods: {
    accounts: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          accounts: { type: "array", items: account },
          auto: { type: "boolean" },
        },
        required: ["accounts", "auto"],
        additionalProperties: false,
      },
    },
    auto: {
      input: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
    },
    activate: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
