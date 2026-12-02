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

const switchLog = {
  type: "object",
  properties: {
    at: { type: "number" },
    from: { type: "string" },
    to: { type: "string" },
    reason: { type: "string" },
  },
  required: ["at", "from", "to", "reason"],
  additionalProperties: false,
}

const settings = {
  type: "object",
  properties: {
    auto: { type: "boolean" },
    mode: { type: "string", enum: ["auto", "manual"] },
    threshold: { type: "number" },
    order: { type: "array", items: { type: "string" } },
  },
  required: ["auto", "mode", "threshold", "order"],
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
          mode: { type: "string", enum: ["auto", "manual"] },
          threshold: { type: "number" },
          order: { type: "array", items: { type: "string" } },
          switches: { type: "array", items: switchLog },
        },
        required: ["accounts", "auto", "mode", "threshold", "order", "switches"],
        additionalProperties: false,
      },
    },
    settings: {
      input: {
        type: "object",
        properties: {
          auto: { type: "boolean" },
          mode: { type: "string", enum: ["auto", "manual"] },
          threshold: { type: "number" },
          order: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
      output: settings,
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
