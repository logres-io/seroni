/**
 * OpenAPI / JSON Schema component definitions for measure wire types (measure contract section 5).
 */

export const DECIMAL_JSON_SCHEMA = {
  type: "string",
  format: "decimal",
} as const;

export const CURRENCY_JSON_SCHEMA = {
  type: "string",
  pattern: "^[A-Z]{3}$",
} as const;

export const UNIT_JSON_SCHEMA = {
  type: "string",
} as const;

export const MONEY_JSON_SCHEMA = {
  type: "object",
  properties: {
    amount: DECIMAL_JSON_SCHEMA,
    currency: CURRENCY_JSON_SCHEMA,
  },
  required: ["amount", "currency"],
  additionalProperties: false,
} as const;

export const QUANTITY_JSON_SCHEMA = {
  type: "object",
  properties: {
    value: DECIMAL_JSON_SCHEMA,
    unit: UNIT_JSON_SCHEMA,
  },
  required: ["value", "unit"],
  additionalProperties: false,
} as const;

export const UNIT_PRICE_JSON_SCHEMA = {
  type: "object",
  properties: {
    price: MONEY_JSON_SCHEMA,
    per: UNIT_JSON_SCHEMA,
  },
  required: ["price", "per"],
  additionalProperties: false,
} as const;
