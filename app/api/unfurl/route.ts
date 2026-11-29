import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import * as http from "node:http";
import * as https from "node:https";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

const REQUEST_TIMEOUT_MS = 4000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

function formatStoreName(hostname: string) {
  const clean = hostname.replace(/^www\./i, "");
  const root = clean.split(".")[0] || clean;
  if (root.toLowerCase() === "kgc") return "Kingdom Gift Centre";
  return root.charAt(0).toUpperCase() + root.slice(1);
}

function extractMeta(html: string, keys: string[]) {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(
        `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
        "i"
      ),
      new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
        "i"
      ),
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match?.[1]) return match[1].trim();
    }
  }
  return "";
}

function isPublicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }

  if (family !== 6 || address.includes(".")) return false;

  const parts = address.toLowerCase().split("::");
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missingGroups = 8 - left.length - right.length;
  if (
    missingGroups < (parts.length === 2 ? 1 : 0) ||
    (parts.length === 1 && missingGroups !== 0)
  ) {
    return false;
  }
  const groups = [...left, ...Array(missingGroups).fill("0"), ...right];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return false;

  const firstGroup = parseInt(groups[0], 16);
  const secondGroup = parseInt(groups[1], 16);
  return !(
    firstGroup < 0x2000 ||
    firstGroup > 0x3fff ||
    firstGroup === 0x2002 ||
    (firstGroup === 0x2001 &&
      [0x0000, 0x0002, 0x0010, 0x0020, 0x0db8].includes(secondGroup))
  );
}

async function getPublicAddress(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported URL protocol.");
  }
  if (url.username || url.password || url.port) {
    throw new Error("Credentials and custom ports are not allowed.");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Host is not publicly routable.");
  }

  const addresses = isIP(hostname)
    ? [{ address: hostname }]
    : await lookup(hostname, { all: true, verbatim: true });

  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("Host is not publicly routable.");
  }
  return addresses[0].address;
}

function requestHtml(url: URL, address: string) {
  return new Promise<{ statusCode: number; location: string | undefined; body: string }>(
    (resolve, reject) => {
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const options: https.RequestOptions = {
        hostname: address,
        port: url.protocol === "https:" ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          Host: url.host,
          "User-Agent": "Mozilla/5.0",
          "Accept-Encoding": "identity",
        },
        timeout: REQUEST_TIMEOUT_MS,
        ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
      };

      const client = url.protocol === "https:" ? https : http;
      const request = client.request(options, (response) => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;

        response.on("data", (chunk: Buffer) => {
          responseBytes += chunk.length;
          if (responseBytes > MAX_RESPONSE_BYTES) {
            request.destroy(new Error("Response is too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode ?? 0,
            location: response.headers.location,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });

      request.on("timeout", () => request.destroy(new Error("Request timed out.")));
      request.on("error", reject);
      request.end();
    }
  );
}

async function fetchProductPage(url: URL, redirects = 0): Promise<string> {
  const address = await getPublicAddress(url);
  const response = await requestHtml(url, address);

  if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.location) {
    if (redirects >= MAX_REDIRECTS) throw new Error("Too many redirects.");
    return fetchProductPage(new URL(response.location, url), redirects + 1);
  }

  return response.statusCode >= 200 && response.statusCode < 300 ? response.body : "";
}

export async function POST(req: Request) {
  try {
    const body: unknown = await req.json();
    if (typeof body !== "object" || body === null || !("url" in body) || typeof body.url !== "string") {
      return NextResponse.json({ error: "A valid link is required." }, { status: 400 });
    }

    const parsed = new URL(body.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return NextResponse.json({ error: "A valid link is required." }, { status: 400 });
    }

    const storeName = formatStoreName(parsed.hostname.replace(/^\[|\]$/g, ""));
    let title = "";
    let price: number | null = null;

    try {
      const html = await fetchProductPage(parsed);
      title =
        extractMeta(html, ["og:title", "twitter:title"]) ||
        html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ||
        "";

      const rawPrice = extractMeta(html, ["product:price:amount", "og:price:amount"]);
      const parsedPrice = rawPrice ? parseFloat(rawPrice.replace(/[^0-9.]/g, "")) : NaN;
      if (!Number.isNaN(parsedPrice) && parsedPrice > 0) price = parsedPrice;
    } catch {
      // Some storefronts block server requests; keep the domain-based suggestion.
    }

    return NextResponse.json({
      store: storeName,
      title: title || `${storeName} item`,
      price,
    });
  } catch {
    return NextResponse.json({ error: "Could not read that link." }, { status: 400 });
  }
}
