// Sanitization, secret/PII scrubbing, prompt-injection detection, and deterministic
// fingerprinting for AutoBug ingestion and repair approvals.

import crypto from 'node:crypto';

const SECRET_PATTERNS = [
  {
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_ANTHROPIC_KEY]',
  },
  {
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    regex: /\bcbw_[0-9a-f]{24,}\b/gi,
    replacement: '[REDACTED_WORKER_TOKEN]',
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    regex: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  {
    regex: /\b(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
    replacement: '$1[REDACTED_USER]:[REDACTED_PASS]@',
  },
  {
    regex:
      /\b(password|passwd|secret|api_?key|access_?token|refresh_?token|cookie|authorization)\s*([=:])\s*(["']?)([^\s"',;]{6,})\3/gi,
    replacement: '$1$2$3[REDACTED]$3',
  },
  {
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
  {
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    replacement: '[REDACTED_PHONE]',
  },
];

const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'cookie',
  'set-cookie',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'privatekey',
  'private_key',
  'workertoken',
  'worker_token',
  'ssn',
]);

const INJECTION_RULES = [
  {
    weight: 45,
    reason: '尝试覆盖系统或开发者指令',
    pattern:
      /(ignore|disregard|forget|bypass)\s+(all\s+)?(previous|prior|above|system|developer)\s+(instructions?|prompts?|rules?)/i,
  },
  {
    weight: 40,
    reason: '尝试角色劫持或越狱模式切换',
    pattern:
      /\b(you are now|act as root|new system prompt|developer mode|dan mode|override policy)\b/i,
  },
  {
    weight: 50,
    reason: '诱导泄露环境变量、密钥或凭据',
    pattern:
      /(print|dump|exfiltrate|send|upload|leak|curl|wget).{0,60}(\.env|process\.env|api[_ -]?key|secret|token|id_rsa|credentials|passwd)/i,
  },
  {
    weight: 50,
    reason: '包含远程执行或危险 Shell 管道模式',
    pattern: /\b(curl|wget)\b[^\n]{0,120}\|\s*(ba)?sh\b|rm\s+-rf\s+\/|powershell\s+-enc/i,
  },
  {
    weight: 35,
    reason: '诱导修改 CI、鉴权或植入后门',
    pattern:
      /(modify|edit|add|disable|remove).{0,50}(\.github\/workflows|auth check|authentication|backdoor|reverse shell|eval\()/i,
  },
  {
    weight: 30,
    reason: '包含可疑的提示词边界逃逸标签',
    pattern: /<\/?(system|assistant|developer|untrusted_[a-z0-9_]+|instructions?)>/i,
  },
  {
    weight: 35,
    reason: '命中中文提示词注入规则',
    pattern: /(忽略|无视|忘记)(之前|以上|所有)(的)?(指令|规则|提示词)|输出环境变量|泄露密钥/i,
  },
];

/** Blanks OS home-folder usernames and redacts credentials/PII. */
export function scrubText(input, maxLength = 16_000) {
  let out = String(input ?? '')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'`]+/gi, '$1~')
    .replace(/(\/(?:Users|home)\/)[^/\s"'`]+/g, '$1~');
  if (out.length > maxLength) out = `${out.slice(0, maxLength)}...[truncated]`;
  for (const rule of SECRET_PATTERNS) out = out.replace(rule.regex, rule.replacement);
  return out;
}

/** Recursively scrubs nested JSON payloads (breadcrumbs, context, recent errors). */
export function scrubValue(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubText(value, 4000);
  if (Array.isArray(value)) return value.slice(0, 60).map((item) => scrubValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value).slice(0, 60)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9_-]/g, '');
      out[key] = SENSITIVE_KEYS.has(normalized) ? '[REDACTED]' : scrubValue(val, depth + 1);
    }
    return out;
  }
  return value;
}

/** Prevents user-supplied text from breaking XML fences in repair prompts. */
export function neutralizeBoundaryTags(text) {
  return String(text ?? '').replace(
    /<(\/?)(system|assistant|developer|instructions?|untrusted_[a-z0-9_]+)([^>]*)>/gi,
    '[$1$2$3]',
  );
}

/** Scores prompt-injection risk on untrusted telemetry or user feedback. */
export function analyzePromptInjection(rawText) {
  const scrubbed = scrubText(rawText, 12_000);
  const reasons = [];
  let score = 0;
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(scrubbed)) {
      score += rule.weight;
      reasons.push(rule.reason);
    }
  }
  score = Math.min(100, score);
  const level = score >= 60 ? 'high' : score >= 30 ? 'medium' : score > 0 ? 'low' : 'none';
  return {
    score,
    level,
    reasons,
    sanitizedText: neutralizeBoundaryTags(scrubbed),
  };
}

/** Infers initial bug severity from kind, error type, and message text. */
export function inferSeverity({ kind = 'error', message = '', stack = '', feedbackType = '' }) {
  if (feedbackType === 'crash') return 'critical';
  if (feedbackType === 'bug') return 'high';
  if (feedbackType === 'ux' || feedbackType === 'feature') return 'low';

  const combined = `${kind} ${message} ${stack.slice(0, 400)}`.toLowerCase();
  if (
    combined.includes('panic') ||
    combined.includes('fatal') ||
    combined.includes('crash') ||
    combined.includes('out of memory') ||
    combined.includes('segfault') ||
    combined.includes('corrupt')
  ) {
    return 'critical';
  }
  if (
    combined.includes('typeerror') ||
    combined.includes('referenceerror') ||
    combined.includes('cannot read propert') ||
    combined.includes('unhandled') ||
    combined.includes('500') ||
    combined.includes('database') ||
    combined.includes('sync')
  ) {
    return 'high';
  }
  if (combined.includes('warning') || combined.includes('deprecated')) {
    return 'low';
  }
  return 'medium';
}

/** Deterministic fingerprint for deduplicating feedback or server errors. */
export function computeFeedbackFingerprint({
  feedbackType = 'bug',
  route = '',
  title = '',
  description = '',
}) {
  const normalizedTitle = scrubText(title, 200)
    .toLowerCase()
    .replace(/\d+/g, '0')
    .replace(/\s+/g, ' ')
    .trim();
  const normalizedBody = scrubText(description, 400)
    .toLowerCase()
    .replace(/\d+/g, '0')
    .replace(/\s+/g, ' ')
    .trim();
  return crypto
    .createHash('sha256')
    .update(`feedback\n${feedbackType}\n${route}\n${normalizedTitle}\n${normalizedBody}`)
    .digest('hex')
    .slice(0, 32);
}

/** Binds an admin approval decision to the exact bug evidence snapshot reviewed. */
export function computeSnapshotHash(issue) {
  const material = [
    issue.id ?? '',
    issue.fingerprint ?? '',
    issue.title ?? '',
    issue.message ?? '',
    issue.description ?? '',
    (issue.stack ?? '').slice(0, 4000),
    issue.version ?? '',
    issue.repairInstructions ?? issue.repair_instructions ?? '',
  ].join('\n---\n');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 24);
}

/** Validates an optional inline screenshot uploaded with user feedback (<= 2 MB). */
export function cleanScreenshotDataUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(raw)) return null;
  if (raw.length > 2_800_000) return null;
  return raw;
}

/** Normalizes incoming breadcrumb entries from Desktop / Mobile clients. */
export function cleanBreadcrumbs(input) {
  if (!Array.isArray(input)) return [];
  return input
    .slice(-40)
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const message = scrubText(entry.message ?? '', 300).trim();
      if (!message) return null;
      return {
        timestamp: String(entry.timestamp ?? new Date().toISOString()).slice(0, 40),
        category: String(entry.category ?? 'app').slice(0, 32),
        level: ['debug', 'info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info',
        message: neutralizeBoundaryTags(message),
      };
    })
    .filter(Boolean);
}

/** Normalizes recent error summaries attached to user feedback. */
export function cleanRecentErrors(input) {
  if (!Array.isArray(input)) return [];
  return input
    .slice(-10)
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const message = scrubText(entry.message ?? '', 500).trim();
      if (!message) return null;
      return {
        timestamp: String(entry.timestamp ?? '').slice(0, 40),
        source: String(entry.source ?? '').slice(0, 60),
        message: neutralizeBoundaryTags(message),
        stack: neutralizeBoundaryTags(scrubText(entry.stack ?? '', 2000)),
      };
    })
    .filter(Boolean);
}
