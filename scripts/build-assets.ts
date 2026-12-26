/** Pre-renders static pages with Effect UI and emits `_headers` into `dist/assets/` for Workers Static Assets. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { aboutPage } from "../src/server/pages/about.ts";
import { homePage } from "../src/server/pages/home.ts";
import { renderDocument } from "../src/server/pages/layout.ts";
import { premierForm } from "../src/server/pages/premier.ts";
import { CACHE_STATIC, NAME_POLL_SCRIPT_HASH, STYLE_HASH } from "../src/server/pages/shell.ts";

export const ROBOTS_TXT = `User-agent: *
Disallow: /players/
Disallow: /matches/
Disallow: /leaderboard
Disallow: /search
Disallow: /premier/
Disallow: /premier?
Disallow: /status/
`;

export const HEADERS_FILE = `/*
  Content-Security-Policy: default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${NAME_POLL_SCRIPT_HASH}'; connect-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: same-origin
  Permissions-Policy: camera=(), geolocation=(), microphone=()
  Strict-Transport-Security: max-age=31536000
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Resource-Policy: same-origin
  Cache-Control: ${CACHE_STATIC}

/robots.txt
  ! Cache-Control
  Cache-Control: public, max-age=86400
`;

const gitRevision = (): string => {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[a-f0-9]{40}$/.test(sha) ? sha : "unknown";
  } catch {
    return "unknown";
  }
};

export const buildAssets = (outDir = "dist/assets", revision = process.env["VS_REVISION"] ?? gitRevision()) => {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "index.html"), Effect.runSync(renderDocument(homePage())));
  writeFileSync(join(outDir, "about.html"), Effect.runSync(renderDocument(aboutPage(revision))));
  writeFileSync(join(outDir, "premier.html"), Effect.runSync(renderDocument(premierForm())));
  writeFileSync(join(outDir, "robots.txt"), ROBOTS_TXT);
  writeFileSync(join(outDir, "_headers"), HEADERS_FILE);
};

if (import.meta.main) {
  buildAssets();
}
