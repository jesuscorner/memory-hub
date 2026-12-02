// src/pii-scanner.ts — Scans content for PII and secrets before indexing.
// Uses ordered pattern matching with overlap detection to avoid false positives.

const PATTERNS: Array<{ name: string; regex: RegExp; action: "block" | "redact"; priority: number }> = [
  // Block (highest priority)
  { name: "private_key_block", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, action: "block", priority: 100 },

  // Secrets (high priority — matched before generic patterns)
  { name: "openrouter_key", regex: /sk-or-v1-[a-zA-Z0-9]{20,}/g, action: "redact", priority: 90 },
  { name: "anthropic_key", regex: /sk-ant-[a-zA-Z0-9]{20,}/g, action: "redact", priority: 90 },
  { name: "openai_api_key", regex: /sk-(?!or-v1-|ant-)[a-zA-Z0-9]{20,}/g, action: "redact", priority: 85 },
  { name: "github_token", regex: /gh[pousr]_[A-Za-z0-9]{36}/g, action: "redact", priority: 85 },
  { name: "google_oauth_secret", regex: /GOCSPX-[a-zA-Z0-9_-]{24,}/g, action: "redact", priority: 85 },
  { name: "aws_access_key", regex: /AKIA[0-9A-Z]{16}/g, action: "redact", priority: 80 },
  { name: "jwt_token", regex: /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, action: "redact", priority: 80 },
  { name: "generic_bearer", regex: /Bearer\s+[a-zA-Z0-9._-]{20,}/gi, action: "redact", priority: 70 },

  // PII (lower priority)
  { name: "email", regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, action: "redact", priority: 60 },
  { name: "iban", regex: /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g, action: "redact", priority: 55 },
  { name: "dni_es", regex: /\b\d{8}[A-HJ-NP-TV-Z]\b/gi, action: "redact", priority: 50 },
  { name: "phone_es", regex: /(?<!\d)(\+34[\s-]?)?[6-9]\d{8}(?!\d)/g, action: "redact", priority: 45 },
  { name: "credit_card", regex: /\b(?:\d[ -]*?){13,16}\b/g, action: "redact", priority: 40 },
  { name: "ipv4_private", regex: /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g, action: "redact", priority: 35 },

  // Generic AWS secret (lowest — only if not matched by access_key)
  { name: "aws_secret_key", regex: /(?<!AKIA)[a-zA-Z0-9/+]{40}(?![a-zA-Z0-9/+])/g, action: "redact", priority: 10 },
];

export interface ScanResult {
  safe: boolean;
  redacted_content: string;
  findings: Array<{ pattern: string; action: string; count: number }>;
  blocked_reason: string | null;
}

interface MatchRange {
  start: number;
  end: number;
  pattern: string;
  action: "block" | "redact";
  priority: number;
  text: string;
}

export function scanContent(content: string): ScanResult {
  const allMatches: MatchRange[] = [];

  for (const p of PATTERNS) {
    p.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.regex.exec(content)) !== null) {
      allMatches.push({
        start: m.index,
        end: m.index + m[0].length,
        pattern: p.name,
        action: p.action,
        priority: p.priority,
        text: m[0],
      });
      if (m[0].length === 0) p.regex.lastIndex++;
    }
  }

  // Sort by priority (desc), then by start position
  allMatches.sort((a, b) => b.priority - a.priority || a.start - b.start);

  // Remove overlapping matches (keep highest priority)
  const kept: MatchRange[] = [];
  const covered: boolean[] = new Array(content.length).fill(false);
  for (const match of allMatches) {
    let overlaps = false;
    for (let i = match.start; i < match.end; i++) {
      if (covered[i]) { overlaps = true; break; }
    }
    if (!overlaps) {
      kept.push(match);
      for (let i = match.start; i < match.end; i++) covered[i] = true;
    }
  }

  // Check for blocked patterns
  const blocked = kept.filter((m) => m.action === "block");
  if (blocked.length > 0) {
    return {
      safe: false,
      redacted_content: "",
      findings: blocked.map((m) => ({ pattern: m.pattern, action: "block", count: 1 })),
      blocked_reason: `Content contains ${blocked[0].pattern}. Content blocked.`,
    };
  }

  // Build redacted content by replacing from end to start
  const redacted = [...content];
  const findings: Array<{ pattern: string; action: string; count: number }> = [];
  const byPattern: Map<string, number> = new Map();

  kept.sort((a, b) => b.start - a.start);
  for (const match of kept) {
    const replacement = `[REDACTED:${match.pattern}]`;
    redacted.splice(match.start, match.end - match.start, replacement);
    byPattern.set(match.pattern, (byPattern.get(match.pattern) ?? 0) + 1);
  }

  for (const [pattern, count] of byPattern) {
    findings.push({ pattern, action: "redact", count });
  }

  return {
    safe: findings.length === 0,
    redacted_content: redacted.join(""),
    findings,
    blocked_reason: null,
  };
}

export function scanBatch(contents: string[]): ScanResult[] {
  return contents.map(scanContent);
}
