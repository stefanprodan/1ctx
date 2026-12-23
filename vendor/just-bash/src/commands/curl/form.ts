/**
 * Form data handling for curl command
 */

import type { FormField } from "./types.js";

/**
 * Replace any unpaired UTF-16 surrogate code units with U+FFFD so
 * `encodeURIComponent` never throws `URIError: URI malformed`.
 */
function toWellFormedUtf16(value: string): string {
  let out = "";
  let chunkStart = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
      }
      if (i > chunkStart) out += value.slice(chunkStart, i);
      out += "\ufffd";
      chunkStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > chunkStart) out += value.slice(chunkStart, i);
      out += "\ufffd";
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return value;
  if (chunkStart < value.length) out += value.slice(chunkStart);
  return out;
}

export function encodeCurlData(value: string): string {
  return encodeURIComponent(toWellFormedUtf16(value))
    .replace(
      /[!'()*]/g,
      // (1ctx curl-urlencode) curl writes its escapes in uppercase hex, %2A
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    .replace(/%20/g, "+");
}

/**
 * (1ctx curl-bytes) encodeCurlData over bytes: each one outside A-Z, a-z,
 * 0-9 and `-._~` as `%XX`, a space as `+`, so a byte that is not UTF-8 is
 * encoded as itself, as curl does.
 */
export function encodeCurlBytes(bytes: Uint8Array): string {
  let encoded = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(char)) encoded += char;
    else if (byte === 0x20) encoded += "+";
    // (1ctx curl-urlencode) in uppercase hex, as curl writes it
    else encoded += `%${byte.toString(16).padStart(2, "0").toUpperCase()}`;
  }
  return encoded;
}

/**
 * URL-encode form data in curl's --data-urlencode format
 * Supports: name=content, =content, content. The `@file` / `name@file` forms
 * are detected in parseOptions and deferred to execute time (see resolveData).
 */
export function encodeFormData(input: string): string {
  // Check for name=value format
  const eqIndex = input.indexOf("=");
  if (eqIndex >= 0) {
    const name = input.slice(0, eqIndex);
    const value = input.slice(eqIndex + 1);
    const encoded = encodeCurlData(value);
    return name ? `${name}=${encoded}` : encoded;
  }
  // Plain value
  return encodeCurlData(input);
}

/**
 * Parse -F/--form field specification
 * Supports: name=value, name=@file, name=<file, name=value;type=mime;filename=alt
 * (with `;type=` and `;filename=` accepted in either order).
 */
export function parseFormField(spec: string): FormField | null {
  const eqIndex = spec.indexOf("=");
  if (eqIndex < 0) return null;

  const name = spec.slice(0, eqIndex);
  let value = spec.slice(eqIndex + 1);
  let filename: string | undefined;
  let contentType: string | undefined;

  // Strip trailing `;type=...` and `;filename=...` parameters in any order.
  while (true) {
    const lastSemi = value.lastIndexOf(";");
    if (lastSemi < 0) break;
    const param = value.slice(lastSemi + 1);
    if (param.startsWith("type=") && contentType === undefined) {
      const parsed = param.slice(5);
      if (!parsed) break;
      contentType = parsed;
      value = value.slice(0, lastSemi);
    } else if (param.startsWith("filename=") && filename === undefined) {
      const parsed = param.slice(9);
      if (!parsed) break;
      filename = parsed;
      value = value.slice(0, lastSemi);
    } else {
      break;
    }
  }

  // @ means file upload, < means file content
  if (value.startsWith("@") || value.startsWith("<")) {
    filename = filename ?? value.slice(1).split("/").pop();
    // Value will be replaced with file content in execute
  }

  return { name, value, filename, contentType };
}

/**
 * Escape a multipart Content-Disposition parameter value (`name` / `filename`)
 * per the WHATWG HTML multipart/form-data encoding algorithm so quotes and
 * line breaks cannot inject headers or break parameter quoting.
 */
function escapeMultipartParam(value: string): string {
  return value
    .replace(/\x00/g, "")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/"/g, "%22");
}

/**
 * Strip CR, LF, and NUL from a multipart part Content-Type value to prevent
 * header injection.
 */
function sanitizeMultipartContentType(value: string): string {
  return value.replace(/[\r\n\x00]/g, "");
}

function randomBoundaryHex(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Generate multipart form data body and boundary
 */
export function generateMultipartBody(
  fields: FormField[],
  // (1ctx curl-bytes) a file's bytes make the body bytes
  fileContents: Map<string, string | Uint8Array>,
): { body: string | Uint8Array<ArrayBuffer>; boundary: string } {
  const resolvedValues: (string | Uint8Array)[] = [];
  for (const field of fields) {
    let value: string | Uint8Array = field.value;
    if (field.value.startsWith("@") || field.value.startsWith("<")) {
      const filePath = field.value.slice(1);
      value = fileContents.get(filePath) ?? "";
    }
    resolvedValues.push(value);
  }

  // Pick a random boundary that does not collide with any field payload.
  let boundary = `----CurlFormBoundary${randomBoundaryHex()}`;
  // (1ctx curl-bytes) a file's bytes are searched as they are
  const holds = (v: string | Uint8Array, text: string): boolean =>
    typeof v === "string"
      ? v.includes(text)
      : Buffer.from(v.buffer, v.byteOffset, v.byteLength).includes(text);
  while (resolvedValues.some((v) => holds(v, `--${boundary}`))) {
    boundary = `----CurlFormBoundary${randomBoundaryHex()}`;
  }

  const parts: (string | Uint8Array)[] = [];

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const value = resolvedValues[i];
    const safeName = escapeMultipartParam(field.name);

    let part = `--${boundary}\r\n`;
    if (field.filename) {
      const safeFilename = escapeMultipartParam(field.filename);
      part += `Content-Disposition: form-data; name="${safeName}"; filename="${safeFilename}"\r\n`;
      if (field.contentType) {
        part += `Content-Type: ${sanitizeMultipartContentType(field.contentType)}\r\n`;
      }
    } else {
      part += `Content-Disposition: form-data; name="${safeName}"\r\n`;
    }
    if (typeof value === "string") {
      part += `\r\n${value}\r\n`;
      parts.push(part);
    } else {
      parts.push(`${part}\r\n`, value, "\r\n");
    }
  }

  parts.push(`--${boundary}--\r\n`);
  if (parts.every((part) => typeof part === "string")) {
    return { body: parts.join(""), boundary };
  }
  // (1ctx curl-bytes) the text in UTF-8, the files as they are
  const encoder = new TextEncoder();
  const chunks = parts.map((part) =>
    typeof part === "string" ? encoder.encode(part) : part,
  );
  const body = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body, boundary };
}
