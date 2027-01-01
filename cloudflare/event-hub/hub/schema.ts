// JSON Schema の小さな部分集合の検査。イベントの型 (inputSchema・payloadSchema) と
// ツールの引数に使う。対応しないキーワードがあれば型の定義の誤りとして例外にする。

export type JsonSchema = {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array" | "null";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: readonly (string | number | boolean)[];
  const?: string | number | boolean;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: "date-time" | "uri";
  items?: JsonSchema;
  maxItems?: number;
};

const KNOWN = new Set([
  "type", "description", "properties", "required", "additionalProperties", "enum", "const",
  "pattern", "minLength", "maxLength", "minimum", "maximum", "format", "items", "maxItems",
]);

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** 型の定義そのものを確かめる (設定の誤りを起動時に見つける)。 */
export function assertSchema(schema: JsonSchema, path = "$"): void {
  for (const key of Object.keys(schema)) {
    if (!KNOWN.has(key)) throw new Error(`${path}: 対応しないキーワード ${key}`);
  }
  if (schema.type === "object") {
    if (schema.additionalProperties !== false) throw new Error(`${path}: object には additionalProperties: false が要る`);
    for (const [k, v] of Object.entries(schema.properties ?? {})) assertSchema(v, `${path}.${k}`);
  }
  if (schema.type === "string" && schema.maxLength === undefined && !schema.enum && schema.const === undefined && !schema.format) {
    throw new Error(`${path}: 文字列には maxLength・enum・const・format のどれかが要る`);
  }
  if (schema.pattern) new RegExp(schema.pattern, "u");
  if (schema.items) assertSchema(schema.items, `${path}[]`);
}

/** 値を検査し、合わない箇所を返す (合えば空)。 */
export function validate(schema: JsonSchema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  const fail = (msg: string) => errors.push(`${path}: ${msg}`);
  if (schema.const !== undefined && value !== schema.const) fail("値が違う");
  if (schema.enum && !schema.enum.includes(value as never)) fail(`${schema.enum.join("・")} のどれかにする`);
  switch (schema.type) {
    case undefined:
      break;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) { fail("object ではない"); break; }
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (!(key in obj)) fail(`${key} が無い`);
      for (const [key, v] of Object.entries(obj)) {
        const sub = schema.properties?.[key];
        if (!sub) { if (schema.additionalProperties === false) fail(`${key} は使えない (使えるのは ${Object.keys(schema.properties ?? {}).join("・") || "なし"})`); continue; }
        errors.push(...validate(sub, v, `${path}.${key}`));
      }
      break;
    }
    case "string": {
      if (typeof value !== "string") { fail("文字列ではない"); break; }
      const len = [...value].length;
      if (schema.minLength !== undefined && len < schema.minLength) fail(`短すぎる (${schema.minLength} 文字以上)`);
      if (schema.maxLength !== undefined && len > schema.maxLength) fail(`長すぎる (${schema.maxLength} 文字まで、今 ${len})`);
      if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) fail(`形が合わない (${schema.pattern})`);
      if (schema.format === "date-time" && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) fail("日時の形ではない");
      if (schema.format === "uri") {
        try { if (new URL(value).protocol !== "https:") fail("https の URL ではない"); } catch { fail("URL ではない"); }
      }
      break;
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) {
        fail(`${schema.type} ではない`); break;
      }
      if (schema.minimum !== undefined && value < schema.minimum) fail(`小さすぎる (${schema.minimum} 以上)`);
      if (schema.maximum !== undefined && value > schema.maximum) fail(`大きすぎる (${schema.maximum} まで)`);
      break;
    }
    case "boolean":
      if (typeof value !== "boolean") fail("真偽値ではない");
      break;
    case "null":
      if (value !== null) fail("null ではない");
      break;
    case "array": {
      if (!Array.isArray(value)) { fail("配列ではない"); break; }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`多すぎる (${schema.maxItems} 個まで)`);
      if (schema.items) value.forEach((v, i) => errors.push(...validate(schema.items!, v, `${path}[${i}]`)));
      break;
    }
  }
  return errors;
}

/** オブジェクトのキーを並べ替えた JSON (購読の引数の比較と id に使う)。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
