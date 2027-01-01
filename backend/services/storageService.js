const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

/**
 * Private Cloud Object Storage (AWS S3 / Cloudflare R2 / MinIO) via pure-Node AWS SigV4.
 * Falls back cleanly to encrypted private local disk when STORAGE_DRIVER != 's3' or credentials are unset.
 */
function getStorageConfig() {
  const driver = String(process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  const endpoint = String(process.env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const region = String(process.env.S3_REGION || 'auto').trim();
  const bucket = String(process.env.S3_BUCKET || '').trim();
  const accessKeyId = String(process.env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.S3_SECRET_ACCESS_KEY || '').trim();
  const forcePathStyle = String(process.env.S3_FORCE_PATH_STYLE || 'true').toLowerCase() !== 'false';
  const configured = Boolean(bucket && accessKeyId && secretAccessKey && (endpoint || region));
  return {
    driver: driver === 's3' && configured ? 's3' : 'local',
    configured,
    endpoint: endpoint || `https://s3.${region}.amazonaws.com`,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
  };
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeS3Key(key) {
  return String(key || '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

function getSigningKey(secretKey, dateStamp, region, service = 's3') {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function buildObjectUrl(cfg, objectKey) {
  const base = new URL(cfg.endpoint);
  const encodedKey = encodeS3Key(objectKey);
  if (cfg.forcePathStyle) {
    return new URL(`${base.origin}/${encodeURIComponent(cfg.bucket)}/${encodedKey}`);
  }
  return new URL(`${base.protocol}//${cfg.bucket}.${base.host}/${encodedKey}`);
}

function getAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function putObject({ objectKey, buffer, contentType = 'application/octet-stream' }) {
  const cfg = getStorageConfig();
  if (cfg.driver !== 's3') {
    const localBase = path.resolve(__dirname, '../uploads/private');
    const fullPath = path.resolve(localBase, objectKey.replace(/^\/+/, ''));
    if (!fullPath.startsWith(localBase)) {
      throw new Error('Invalid local storage key.');
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buffer);
    return Promise.resolve({ driver: 'local', key: objectKey, path: fullPath });
  }

  return new Promise((resolve, reject) => {
    const url = buildObjectUrl(cfg, objectKey);
    const { amzDate, dateStamp } = getAmzDate();
    const payloadHash = sha256Hex(buffer);
    const canonicalHeaders =
      `content-type:${contentType}\n` +
      `host:${url.host}\n` +
      `x-amz-content-sha256:${payloadHash}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [
      'PUT',
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
    const signingKey = getSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    const authHeader = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname,
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'x-amz-content-sha256': payloadHash,
          'x-amz-date': amzDate,
          Authorization: authHeader,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ driver: 's3', key: `s3://${cfg.bucket}/${objectKey}`, bucket: cfg.bucket });
          } else {
            reject(new Error(`S3/R2 PUT failed (${res.statusCode}): ${body.slice(0, 200)}`));
          }
        });
      }
    );
    req.setTimeout(15000, () => req.destroy(new Error('S3/R2 upload timed out')));
    req.on('error', reject);
    req.write(buffer);
    req.end();
  });
}

function getSignedDownloadUrl(objectKey, expiresSeconds = 300) {
  const cfg = getStorageConfig();
  if (cfg.driver !== 's3') return null;

  const cleanKey = String(objectKey || '').replace(/^s3:\/\/[^/]+\//, '');
  const url = buildObjectUrl(cfg, cleanKey);
  const { amzDate, dateStamp } = getAmzDate();
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.min(Math.max(Number(expiresSeconds) || 300, 60), 3600)),
    'X-Amz-SignedHeaders': 'host',
  });
  params.sort();
  const canonicalQuery = params.toString();
  const canonicalRequest = [
    'GET',
    url.pathname,
    canonicalQuery,
    `host:${url.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = getSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function getStorageStatus() {
  const cfg = getStorageConfig();
  return {
    driver: cfg.driver,
    s3_configured: cfg.configured,
    bucket: cfg.configured ? cfg.bucket : null,
    region: cfg.configured ? cfg.region : null,
    endpoint_preview: cfg.configured ? new URL(cfg.endpoint).host : null,
  };
}

module.exports = {
  getStorageConfig,
  getStorageStatus,
  putObject,
  getSignedDownloadUrl,
};
