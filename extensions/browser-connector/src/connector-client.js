/**
 * HTTP client for talking to Capsio Desktop's local loopback connector (`127.0.0.1:23128`).
 */

export const DEFAULT_PORT = 23128;

/**
 * Encodes a UTF-8 string into standard Base64 without Latin-1 limitations.
 * @param {string} text
 * @returns {string}
 */
export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Checks whether raw bytes contain the `%PDF-` magic header within the first 1024 bytes.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function hasPdfMagic(bytes) {
  if (!bytes || bytes.length < 5) return false;
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

export function baseUrlForPort(port = DEFAULT_PORT) {
  const parsed = Number(port) || DEFAULT_PORT;
  return `http://127.0.0.1:${parsed}`;
}

export async function pingCapsio(port = DEFAULT_PORT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`${baseUrlForPort(port)}/v1/ping`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function listCapsioProjects(port = DEFAULT_PORT) {
  const res = await fetch(`${baseUrlForPort(port)}/v1/projects`, { method: 'GET' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `无法获取项目列表（HTTP ${res.status}）`);
  }
  return data.projects || [];
}

/**
 * Sends a paper (either raw PDF bytes fetched in the browser session, or fallback pdfUrl) to Capsio Desktop.
 * @param {number} port
 * @param {{ pdfBytes?: Uint8Array | null, pdfUrl?: string, meta: Record<string, any> }} payload
 */
export async function importToCapsio(port, { pdfBytes, pdfUrl, meta }) {
  const endpoint = `${baseUrlForPort(port)}/v1/import`;
  let res;
  if (pdfBytes && pdfBytes.byteLength > 0) {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/pdf',
        'X-Capsio-Meta': utf8ToBase64(JSON.stringify(meta)),
      },
      body: pdfBytes,
    });
  } else {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...meta, pdfUrl }),
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `导入失败（HTTP ${res.status}）`);
  }
  return data;
}
