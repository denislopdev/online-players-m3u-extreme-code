"use strict";

const dns = require("dns");
const net = require("net");
const { URL } = require("url");

/**
 * Shared proxy guardrails: CORS allowlist, per-IP rate limit, and
 * DNS-aware SSRF blocking (rejects private/link-local/metadata IPs).
 */

const DEFAULT_ALLOWED_ORIGINS = [
  "https://denislopdev.github.io",
  "http://127.0.0.1:3000",
  "http://localhost:3000",
  "http://127.0.0.1:4173",
  "http://localhost:4173"
];

const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(","))
  .split(",")
  .map(function (value) {
    return value.trim().replace(/\/+$/, "");
  })
  .filter(Boolean);

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX =
  Math.max(1, parseInt(process.env.RATE_LIMIT_PER_MIN || "180", 10) || 180);

const rateBuckets = new Map();

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return String(forwarded).split(",")[0].trim();
  }
  return String(req.ip || req.socket.remoteAddress || "").replace(/^::ffff:/, "");
}

function pruneRateBuckets(now) {
  if (rateBuckets.size < 500) {
    return;
  }
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.windowStart > RATE_WINDOW_MS * 2) {
      rateBuckets.delete(key);
    }
  }
}

function isRateLimited(req) {
  const ip = clientIp(req) || "unknown";
  const now = Date.now();
  pruneRateBuckets(now);
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > RATE_MAX;
}

function originAllowed(origin) {
  if (!origin) {
    return false;
  }
  const normalized = String(origin).trim().replace(/\/+$/, "");
  return ALLOWED_ORIGINS.indexOf(normalized) !== -1;
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type, Accept");
  }
}

function corsMiddleware(req, res, next) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  applyCors(req, res);

  if (req.method === "OPTIONS") {
    if (!originAllowed(req.headers.origin)) {
      res.status(403).end();
      return;
    }
    res.status(204).end();
    return;
  }

  if (isRateLimited(req)) {
    res.status(429).json({ error: "Too many requests. Try again in a minute." });
    return;
  }

  next();
}

function isBlockedHostname(hostname) {
  const host = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");

  if (!host) {
    return true;
  }

  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    return true;
  }

  if (net.isIP(host)) {
    return isBlockedIp(host);
  }

  return false;
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce(function (acc, part) {
    return (acc << 8) + (parseInt(part, 10) || 0);
  }, 0) >>> 0;
}

function inCidr(ip, base, bits) {
  const shift = 32 - bits;
  return ipv4ToInt(ip) >>> shift === ipv4ToInt(base) >>> shift;
}

function isBlockedIp(ip) {
  const value = String(ip || "").toLowerCase();

  if (net.isIPv4(value)) {
    return (
      inCidr(value, "0.0.0.0", 8) ||
      inCidr(value, "10.0.0.0", 8) ||
      inCidr(value, "127.0.0.0", 8) ||
      inCidr(value, "169.254.0.0", 16) ||
      inCidr(value, "172.16.0.0", 12) ||
      inCidr(value, "192.168.0.0", 16) ||
      inCidr(value, "100.64.0.0", 10) ||
      inCidr(value, "192.0.0.0", 24) ||
      inCidr(value, "192.0.2.0", 24) ||
      inCidr(value, "198.18.0.0", 15) ||
      inCidr(value, "198.51.100.0", 24) ||
      inCidr(value, "203.0.113.0", 24) ||
      inCidr(value, "224.0.0.0", 4) ||
      inCidr(value, "240.0.0.0", 4)
    );
  }

  if (net.isIPv6(value)) {
    if (value === "::" || value === "::1") {
      return true;
    }
    // IPv4-mapped IPv6
    if (value.indexOf(".") !== -1) {
      const mapped = value.split(":").pop();
      if (net.isIPv4(mapped)) {
        return isBlockedIp(mapped);
      }
    }
    const normalized = value.replace(/^::ffff:/, "");
    if (net.isIPv4(normalized)) {
      return isBlockedIp(normalized);
    }
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast
    return (
      value.indexOf("fc") === 0 ||
      value.indexOf("fd") === 0 ||
      value.indexOf("fe8") === 0 ||
      value.indexOf("fe9") === 0 ||
      value.indexOf("fea") === 0 ||
      value.indexOf("feb") === 0 ||
      value.indexOf("ff") === 0
    );
  }

  return true;
}

function validateUrlAsync(rawUrl, callback) {
  if (!rawUrl || typeof rawUrl !== "string") {
    callback(new Error("URL is missing"));
    return;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    callback(new Error("Invalid URL"));
    return;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    callback(new Error("Only HTTP and HTTPS links are allowed"));
    return;
  }

  if (parsed.username || parsed.password) {
    callback(new Error("Credentials in URLs are not allowed"));
    return;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");

  if (isBlockedHostname(hostname)) {
    callback(new Error("This address is not allowed"));
    return;
  }

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      callback(new Error("This address is not allowed"));
      return;
    }
    callback(null, parsed);
    return;
  }

  dns.lookup(hostname, { all: true, verbatim: true }, function (error, addresses) {
    if (error || !addresses || !addresses.length) {
      callback(new Error("Could not resolve host"));
      return;
    }

    for (let i = 0; i < addresses.length; i++) {
      if (isBlockedIp(addresses[i].address)) {
        callback(new Error("This address is not allowed"));
        return;
      }
    }

    callback(null, parsed);
  });
}

module.exports = {
  ALLOWED_ORIGINS,
  applyCors,
  corsMiddleware,
  validateUrlAsync,
  isBlockedIp,
  isBlockedHostname
};
