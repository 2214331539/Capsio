import crypto from 'node:crypto';

// Presigned OSS URLs with signature V4 (OSS4-HMAC-SHA256). V1 is unavailable to
// accounts created after 2025-03-01 and to buckets created after 2025-09-01.
const ALGORITHM = 'OSS4-HMAC-SHA256';

// RFC 3986 encoding: only unreserved characters stay literal.
const uriEncode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodedPath = (key) => key.split('/').map(uriEncode).join('/');

function endpointHost(endpoint, bucket) {
  const host = endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  // Alibaba OSS virtual-hosted URLs put the bucket in the host. Accept both
  // `oss-cn-*.aliyuncs.com` and an already-qualified bucket endpoint so the
  // deployment file remains portable across regions and custom CNAMEs.
  return host === bucket || host.startsWith(`${bucket}.`) ? host : `${bucket}.${host}`;
}

/** The region in the signing scope: OSS_REGION, or the `oss-<region>` part of the endpoint. */
export function regionOf(oss) {
  if (oss.region) return oss.region;
  const match = /(?:^|\.|\/\/)oss-([a-z0-9-]+?)(?:-internal)?\.aliyuncs\.com/.exec(oss.endpoint);
  if (!match) throw new Error('OSS_REGION is required when the endpoint does not name a region');
  return match[1];
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

export function signingKey(secret, date, region) {
  const dateKey = hmac(`aliyun_v4${secret}`, date);
  return hmac(hmac(hmac(dateKey, region), 'oss'), 'aliyun_v4_request');
}

/** Hex signature of a canonical request, per the OSS V4 string-to-sign. */
export function signatureV4({ secret, timestamp, region, canonicalRequest }) {
  const date = timestamp.slice(0, 8);
  const stringToSign = [
    ALGORITHM,
    timestamp,
    `${date}/${region}/oss/aliyun_v4_request`,
    sha256Hex(canonicalRequest),
  ].join('\n');
  return crypto
    .createHmac('sha256', signingKey(secret, date, region))
    .update(stringToSign)
    .digest('hex');
}

const isoBasic = (seconds) =>
  new Date(seconds * 1000)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

function sign(config, method, key, now, { contentType = '', contentLength = null } = {}) {
  const { bucket, accessKeyId, accessKeySecret, urlTtl } = config.oss;
  const region = regionOf(config.oss);
  const timestamp = isoBasic(now);
  const signedAdditional = [];
  const headerEntries = [];
  if (contentLength !== null && contentLength !== undefined) {
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      throw new Error(`Invalid OSS content length: ${contentLength}`);
    }
    signedAdditional.push('content-length');
    headerEntries.push(['content-length', String(contentLength)]);
  }
  const cleanType = String(contentType ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (cleanType) {
    headerEntries.push(['content-type', cleanType]);
  }
  headerEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const additionalHeaders = signedAdditional.sort().join(';');
  const query = {
    ...(additionalHeaders ? { 'x-oss-additional-headers': additionalHeaders } : {}),
    'x-oss-credential': `${accessKeyId}/${timestamp.slice(0, 8)}/${region}/oss/aliyun_v4_request`,
    'x-oss-date': timestamp,
    'x-oss-expires': String(urlTtl),
    'x-oss-signature-version': ALGORITHM,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${uriEncode(name)}=${uriEncode(query[name])}`)
    .join('&');
  // Content-Type is signed whenever a request carries it, and Content-Length is bound via
  // x-oss-additional-headers on presigned PUTs so uploads cannot exceed their declared size.
  const headers = headerEntries.map(([name, value]) => `${name}:${value}\n`).join('');
  const canonicalRequest = [
    method,
    // The canonical URI names the bucket even for virtual-hosted URLs.
    `/${bucket}/${encodedPath(key)}`,
    canonicalQuery,
    headers,
    additionalHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const signature = signatureV4({
    secret: accessKeySecret,
    timestamp,
    region,
    canonicalRequest,
  });
  const host = endpointHost(config.oss.endpoint, bucket);
  return `https://${host}/${encodedPath(key)}?${canonicalQuery}&x-oss-signature=${signature}`;
}

export function objectKey(projectId, sha256) {
  return `projects/${projectId}/blobs/${sha256.toLowerCase()}`;
}

export function signedUploadUrl(
  config,
  key,
  contentType,
  now = Math.floor(Date.now() / 1000),
  contentLength = null,
) {
  return sign(config, 'PUT', key, now, { contentType, contentLength });
}

export function signedDownloadUrl(config, key, now = Math.floor(Date.now() / 1000)) {
  return sign(config, 'GET', key, now);
}

export function signedDeleteUrl(config, key, now = Math.floor(Date.now() / 1000)) {
  return sign(config, 'DELETE', key, now);
}

export async function deleteObject(config, key) {
  const response = await fetch(signedDeleteUrl(config, key), { method: 'DELETE' });
  if (!response.ok && response.status !== 404) {
    throw new Error(`OSS 删除失败：${response.status}`);
  }
}

/** The stored object's size in bytes, or null when nothing is stored under the key. */
export async function objectSize(config, key, now = Math.floor(Date.now() / 1000)) {
  const response = await fetch(sign(config, 'HEAD', key, now), {
    method: 'HEAD',
    // Uncompressed, or OSS answers text/JSON types without a Content-Length (and Number(null) === 0).
    headers: { 'accept-encoding': 'identity' },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`OSS 查询失败：${response.status}`);
  const length = response.headers.get('content-length');
  if (length === null || !/^\d+$/.test(length.trim())) {
    throw new Error('OSS 未返回有效的文件大小。');
  }
  return Number(length);
}
