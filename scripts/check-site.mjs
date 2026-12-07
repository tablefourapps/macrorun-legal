#!/usr/bin/env node
/**
 * Mechanical checks for the static GitHub Pages site.
 *
 *   node scripts/check-site.mjs
 *
 * Does not judge legal wording. Fails when page structure, internal links,
 * required head tags, the Privacy/Terms effective dates, or CNAME drift.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_HOST = "macrorun.tablefourapps.com";
const VOID = new Set(
  "area,base,br,col,embed,hr,img,input,link,meta,param,source,track,wbr".split(","),
);

function attrsOf(raw) {
  const attrs = {};
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(raw))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}

/** Parse one HTML document. Tolerates the `/>` form on void tags. */
export function analyze(html) {
  const errors = [];
  const ids = new Set();
  const hrefs = [];
  let footerInsideMain = false;
  let hasCharset = false;
  let hasViewport = false;
  let title = "";
  const stack = [];
  const re = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/g;
  let match;
  while ((match = re.exec(html))) {
    if (!match[1]) continue;
    const name = match[1].toLowerCase();
    const raw = match[2].replace(/\/\s*$/, "");
    const isEnd = match[0].startsWith("</");
    if (isEnd) {
      if (VOID.has(name)) {
        errors.push(`closing tag for void element </${name}>`);
        continue;
      }
      if (stack.at(-1) !== name) {
        errors.push(
          `mismatched </${name}>${stack.length ? `, expected </${stack.at(-1)}>` : ""}`,
        );
      } else {
        stack.pop();
      }
      continue;
    }
    const attrs = attrsOf(raw);
    if (attrs.id) {
      if (ids.has(attrs.id)) errors.push(`duplicate id "${attrs.id}"`);
      ids.add(attrs.id);
    }
    if (name === "a" && attrs.href != null) hrefs.push(attrs.href);
    if (name === "meta") {
      if (attrs.charset) hasCharset = true;
      if ((attrs.name || "").toLowerCase() === "viewport") hasViewport = true;
    }
    if (name === "footer" && stack.includes("main")) footerInsideMain = true;
    if (!VOID.has(name)) stack.push(name);
  }
  const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
  title = titleMatch ? titleMatch[1].trim() : "";
  if (!title) errors.push("missing <title>");
  if (!hasCharset) errors.push('missing <meta charset="utf-8">');
  if (!hasViewport) errors.push('missing <meta name="viewport">');
  if (footerInsideMain) errors.push("<footer> is nested inside <main>");
  if (stack.length) errors.push(`unclosed <${stack.join(">, <")}>`);
  return { errors, ids, hrefs };
}

function htmlFiles(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "scripts" || name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) htmlFiles(path, acc);
    else if (name.endsWith(".html")) acc.push(path);
  }
  return acc;
}

function routeFor(relPath) {
  const posix = relPath.split("\\").join("/");
  if (posix === "index.html") return "/";
  if (posix.endsWith("/index.html")) return `/${posix.slice(0, -"index.html".length)}`;
  return `/${posix}`;
}

function effectiveDate(html) {
  const match = html.match(/<strong>Effective date:<\/strong>\s*([^<\n]+)/);
  return match ? match[1].trim() : null;
}

export function checkSite(dir = root) {
  const problems = [];
  const pages = new Map();
  for (const path of htmlFiles(dir)) {
    const rel = relative(dir, path);
    const html = readFileSync(path, "utf8");
    const page = analyze(html);
    const route = routeFor(rel);
    pages.set(route, page);
    for (const error of page.errors) problems.push(`${rel}: ${error}`);
    if (rel === "privacy/index.html" || rel === "terms/index.html") {
      page.effectiveDate = effectiveDate(html);
      if (!page.effectiveDate) problems.push(`${rel}: missing effective date`);
    }
  }

  const privacy = pages.get("/privacy/");
  const terms = pages.get("/terms/");
  if (!privacy) problems.push("missing privacy/index.html");
  if (!terms) problems.push("missing terms/index.html");
  if (privacy?.effectiveDate && terms?.effectiveDate && privacy.effectiveDate !== terms.effectiveDate) {
    problems.push(
      `effective dates differ: privacy "${privacy.effectiveDate}", terms "${terms.effectiveDate}"`,
    );
  }

  for (const [route, page] of pages) {
    for (const href of page.hrefs) {
      if (/^(https?:|mailto:|tel:)/i.test(href)) continue;
      const hashAt = href.indexOf("#");
      const path = hashAt === -1 ? href : href.slice(0, hashAt);
      const hash = hashAt === -1 ? "" : href.slice(hashAt + 1);
      const targetRoute = path === "" ? route : path;
      const target = pages.get(targetRoute);
      if (!target) {
        problems.push(`${route} links to ${href}, which is not a page on this site`);
        continue;
      }
      if (hash && !target.ids.has(hash)) {
        problems.push(`${route} links to ${href}, and #${hash} is not on that page`);
      }
    }
  }

  try {
    const host = readFileSync(join(dir, "CNAME"), "utf8").trim();
    if (host !== EXPECTED_HOST) {
      problems.push(`CNAME is "${host}", expected ${EXPECTED_HOST}`);
    }
    if (host.includes("/") || host.includes(" ")) {
      problems.push("CNAME must be a single hostname");
    }
  } catch {
    problems.push("missing CNAME");
  }
  return problems;
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function selfTest() {
  const badFooter = analyze(
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>T</title></head><body><main><footer></footer></main></body></html>",
  );
  assert(badFooter.errors.some((e) => e.includes("nested inside <main>")), "footer nesting");

  const broken = analyze(
    "<!DOCTYPE html><html><head><title>T</title></head><body><a href=\"#missing\">x</a></body></html>",
  );
  assert(broken.errors.some((e) => e.includes("charset")), "charset required");
  assert(broken.errors.some((e) => e.includes("viewport")), "viewport required");
  assert(!broken.ids.has("missing"), "absent anchor");

  const ok = analyze(
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\" /><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" /><title>Ok</title></head><body><main><h1>Ok</h1></main><footer><a href=\"/#product\">Product</a></footer></body></html>",
  );
  assert(ok.errors.length === 0, `valid page flagged: ${ok.errors.join("; ")}`);
  assert(ok.hrefs[0] === "/#product", "href kept");

  const dir = mkdtempSync(join(tmpdir(), "site-check-"));
  try {
    mkdirSync(join(dir, "privacy"));
    mkdirSync(join(dir, "terms"));
    const head =
      '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>T</title></head><body>';
    writeFileSync(join(dir, "index.html"), `${head}<main id="product"></main></body></html>`);
    writeFileSync(
      join(dir, "privacy/index.html"),
      `${head}<p><strong>Effective date:</strong> October 9, 2026</p><a href="#nope">x</a><a href="/missing/">y</a></body></html>`,
    );
    writeFileSync(
      join(dir, "terms/index.html"),
      `${head}<p><strong>Effective date:</strong> September 24, 2026</p></body></html>`,
    );
    writeFileSync(join(dir, "CNAME"), `${EXPECTED_HOST}\n`);
    const problems = checkSite(dir);
    assert(problems.some((p) => p.includes("effective dates differ")), `dates: ${problems.join(" | ")}`);
    assert(problems.some((p) => p.includes("#nope")), `anchor: ${problems.join(" | ")}`);
    assert(problems.some((p) => p.includes("/missing/")), `route: ${problems.join(" | ")}`);
    assert(!problems.some((p) => p.includes("CNAME")), "valid CNAME accepted");

    const cnamePath = join(dir, "CNAME");
    for (const contents of ["", " \n", "wrong.example\n"]) {
      writeFileSync(cnamePath, contents);
      assert(checkSite(dir).some((p) => p.startsWith("CNAME is ")), `invalid CNAME: ${JSON.stringify(contents)}`);
    }
    rmSync(cnamePath);
    assert(checkSite(dir).includes("missing CNAME"), "missing CNAME rejected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

selfTest();
const problems = checkSite();
if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log("site checks passed");
