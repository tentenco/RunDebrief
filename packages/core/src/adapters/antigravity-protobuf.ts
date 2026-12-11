import type { TokenUsageEvent } from "../types.js";
import { exactProviderIdentifier } from "./usage.js";

// Allowlisted protobuf wire fields observed in Antigravity CLI step_format 0.
// Never recursively search arbitrary strings: context, reasoning and credentials
// can coexist with the user/answer fields in the same payload.
export type ProtoField = { number: number; value: number | Buffer };
const MAX_PROTO_BYTES = 4 * 1024 * 1024;
export function protoFields(input: Buffer): ProtoField[] {
  if (input.length > MAX_PROTO_BYTES) throw new Error("Antigravity payload exceeds limit");
  let offset = 0;
  const fields: ProtoField[] = [];
  const varint = (): number => {
    let value = 0;
    let factor = 1;
    for (let count = 0; count < 10 && offset < input.length; count++) {
      const byte = input[offset++]!;
      value += (byte & 127) * factor;
      if (byte < 128) {
        if (!Number.isSafeInteger(value)) throw new Error("Unsafe protobuf integer");
        return value;
      }
      factor *= 128;
    }
    throw new Error("Truncated protobuf varint");
  };
  while (offset < input.length) {
    if (fields.length >= 100_000) throw new Error("Too many protobuf fields");
    const key = varint();
    const number = Math.floor(key / 8);
    const wire = key % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    if (wire === 0) fields.push({ number, value: varint() });
    else if (wire === 2 || wire === 1 || wire === 5) {
      const size = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (size > input.length - offset) throw new Error("Truncated protobuf field");
      if (wire === 2) fields.push({ number, value: input.subarray(offset, offset + size) });
      offset += size;
    } else throw new Error("Unsupported protobuf wire type");
  }
  return fields;
}
export function protoBytes(fields: ProtoField[], number: number): Buffer | null {
  const value = fields.find(field => field.number === number)?.value;
  return Buffer.isBuffer(value) ? value : null;
}
export function protoInt(fields: ProtoField[], number: number): number | null {
  const value = fields.find(field => field.number === number)?.value;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export function protoText(fields: ProtoField[], number: number): string | null {
  const bytes = protoBytes(fields, number);
  return bytes === null ? null : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
export function antigravityMessage(type: number, payload: Buffer): { role: string; text: string } | null {
  if (type !== 14 && type !== 15) return null;
  const body = protoBytes(protoFields(payload), type === 14 ? 19 : 20);
  if (!body) return null;
  const text = protoText(protoFields(body), type === 14 ? 2 : 1);
  return text?.trim() ? { role: type === 14 ? "user" : "assistant", text } : null;
}
export function antigravityTimestamp(metadata: Buffer): string | null {
  const encoded = protoBytes(protoFields(metadata), 1);
  if (!encoded) return null;
  const fields = protoFields(encoded);
  const seconds = fields.find(field => field.number === 1)?.value;
  const nanos = fields.find(field => field.number === 2)?.value ?? 0;
  if (typeof seconds !== "number" || typeof nanos !== "number" || nanos >= 1_000_000_000) return null;
  const time = new Date(seconds * 1_000 + Math.floor(nanos / 1_000_000));
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}

// Reads allowlisted gen_metadata fields: outer field 1 -> field 3 (model enum)
// and field 19 (provider model name string).
export function antigravityGenModel(data: Buffer): { modelEnum: number; modelName: string } | null {
  try {
    const outer = protoFields(data);
    const innerBytes = protoBytes(outer, 1);
    if (!innerBytes) return null;
    const inner = protoFields(innerBytes);
    const modelEnum = protoInt(inner, 3);
    const modelName = exactProviderIdentifier(protoText(inner, 19));
    if (modelEnum === null || modelName === null) return null;
    return { modelEnum, modelName };
  } catch {
    return null;
  }
}

// Reads allowlisted steps.metadata usage fields: field 9 ->
//   9.1 model enum (fallback top-level field 11),
//   9.2 uncached input tokens,
//   9.3 output tokens (= 9.9 thinking + 9.10 visible response),
//   9.5 cache-read input tokens,
//   9.7 response identifier (fallback "step:<idx>"),
//   9.9 reasoning/thinking output tokens.
export function antigravityStepUsage(
  metadata: Buffer,
  stepIdx: number,
  timestamp: string | null,
  modelByEnum: ReadonlyMap<number, string>,
): TokenUsageEvent | null {
  if (metadata.length === 0) return null;
  const fields = protoFields(metadata);
  const usageBytes = protoBytes(fields, 9);
  if (!usageBytes) return null;
  const usage = protoFields(usageBytes);
  const rawBaseInput = protoInt(usage, 2);
  const rawOutput = protoInt(usage, 3);
  const rawCacheRead = protoInt(usage, 5);
  if (rawBaseInput === null && rawOutput === null && rawCacheRead === null) {
    return null;
  }
  const baseInputTokens = rawBaseInput ?? 0;
  const cacheReadInputTokens = rawCacheRead ?? 0;
  const cacheCreationInputTokens = 0;
  const outputTokens = rawOutput ?? 0;
  const reasoningOutputTokens = protoInt(usage, 9) ?? 0;
  const inputTokens = safeAdd(baseInputTokens, cacheReadInputTokens);
  const totalTokens = inputTokens === null ? null : safeAdd(inputTokens, outputTokens);
  if (inputTokens === null || totalTokens === null) return null;

  const modelEnum = protoInt(usage, 1) ?? protoInt(fields, 11);
  const model = modelEnum !== null ? (modelByEnum.get(modelEnum) ?? null) : null;
  let responseId: string | null = null;
  try {
    responseId = exactProviderIdentifier(protoText(usage, 7));
  } catch {
    responseId = null;
  }
  return {
    providerMessageId: responseId ?? `step:${stepIdx}`,
    model,
    inputTokens,
    baseInputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    outputTokens,
    reasoningOutputTokens,
    providerTotalTokens: totalTokens,
    totalTokens,
    observedAt: timestamp,
  };
}

function safeAdd(left: number, right: number): number | null {
  const sum = left + right;
  return Number.isSafeInteger(sum) && sum >= 0 ? sum : null;
}
