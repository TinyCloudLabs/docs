#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = join(ROOT, "reference/protocol/capabilities.mdx");
const REPOSITORY = "TinyCloudLabs/tinycloud-node";
const REF = "main";
const REGISTRY_PATH = "capabilities.json";
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const USER_AGENT = "tinycloud-docs-sync-capabilities";
const LOCAL_REGISTRY = process.env.TINYCLOUD_CAPABILITIES_PATH;
const CHECK = process.argv.includes("--check");
// Text shown under a service's heading, above its table.
const SERVICE_NOTES = {
  "tinycloud.duckdb": [
    "<Note>",
    "  From version 1.26.67, TinyCloud's hosted node, container images, and release archives don't support DuckDB databases, so these abilities can't be used there. Use `tinycloud.sql` instead. The names stay listed because existing signed permissions can contain them. Those permissions stay valid for the other abilities they include.",
    "</Note>",
  ],
};

function assertCommitSha(sha, context) {
  if (typeof sha !== "string" || !COMMIT_SHA_PATTERN.test(sha)) {
    throw new Error(
      `Expected a 40-character lowercase hex commit SHA for ${context}, got ${JSON.stringify(sha)}`,
    );
  }
  return sha;
}

async function loadRegistry() {
  if (LOCAL_REGISTRY) {
    const localPath = resolve(LOCAL_REGISTRY);
    const raw = await readFile(localPath, "utf8");
    let stdout;
    try {
      stdout = execFileSync(
        "git",
        ["-C", dirname(localPath), "log", "-n", "1", "--format=%H", "--", basename(localPath)],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      const detail = error?.stderr?.toString?.().trim() || error?.message || String(error);
      throw new Error(`Could not resolve the latest commit for ${localPath}: ${detail}`);
    }
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new Error(
        `Could not resolve the latest commit for ${localPath}: file is untracked or has no commit history`,
      );
    }
    const sourceGitSha = assertCommitSha(trimmed, localPath);
    return { raw, sourceGitSha };
  }

  const commitsUrl = new URL(`https://api.github.com/repos/${REPOSITORY}/commits`);
  commitsUrl.searchParams.set("sha", REF);
  commitsUrl.searchParams.set("path", REGISTRY_PATH);
  commitsUrl.searchParams.set("per_page", "1");

  const commitResponse = await fetch(commitsUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
  });
  if (commitResponse.status !== 200) {
    throw new Error(
      `Could not resolve latest ${REGISTRY_PATH} commit on ${REPOSITORY}@${REF}: HTTP ${commitResponse.status}`,
    );
  }
  const commits = await commitResponse.json();
  if (!Array.isArray(commits) || commits.length === 0) {
    throw new Error(`No commits found for ${REGISTRY_PATH} on ${REPOSITORY}@${REF}`);
  }
  const sourceGitSha = assertCommitSha(commits[0]?.sha, `${REPOSITORY}@${REF}:${REGISTRY_PATH}`);

  const registryResponse = await fetch(
    `https://raw.githubusercontent.com/${REPOSITORY}/${sourceGitSha}/${REGISTRY_PATH}`,
    {
      headers: {
        "User-Agent": USER_AGENT,
      },
    },
  );
  if (registryResponse.status !== 200) {
    throw new Error(`Could not fetch ${REGISTRY_PATH} at ${sourceGitSha}: HTTP ${registryResponse.status}`);
  }
  return { raw: await registryResponse.text(), sourceGitSha };
}

function validate(registry) {
  const statuses = new Set(["active", "deprecated-alias", "reserved"]);
  const seen = new Set();

  if (!Number.isInteger(registry.version) || !Array.isArray(registry.capabilities)) {
    throw new Error("Invalid capability registry: expected version and capabilities");
  }

  for (const capability of registry.capabilities) {
    if (!capability.urn?.startsWith(`${capability.service}/`)) {
      throw new Error(`Capability ${capability.urn} does not belong to ${capability.service}`);
    }
    if (!statuses.has(capability.status)) {
      throw new Error(`Capability ${capability.urn} has unknown status ${capability.status}`);
    }
    if (seen.has(capability.urn)) {
      throw new Error(`Duplicate capability ${capability.urn}`);
    }
    if (capability.status === "deprecated-alias" && !capability.aliasOf) {
      throw new Error(`Deprecated alias ${capability.urn} has no aliasOf target`);
    }
    seen.add(capability.urn);
  }
}

function relationship(capability) {
  if (capability.aliasOf) return `Alias of \`${capability.aliasOf}\``;
  if (capability.implies?.length) {
    return `Implies ${capability.implies.map((urn) => `\`${urn}\``).join(", ")}`;
  }
  return "—";
}

function notes(capability) {
  return capability.notes
    ? capability.notes
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("|", "\\|")
        .replaceAll("{", "&#123;")
        .replaceAll("}", "&#125;")
        .replaceAll(/\s+/g, " ")
    : "—";
}

function render({ registry, sourceGitSha, sourceHash }) {
  const grouped = new Map();
  const counts = new Map();
  for (const capability of registry.capabilities) {
    grouped.set(capability.service, [...(grouped.get(capability.service) ?? []), capability]);
    counts.set(capability.status, (counts.get(capability.status) ?? 0) + 1);
  }
  const sourceUrl = `https://github.com/${REPOSITORY}/blob/${sourceGitSha}/${REGISTRY_PATH}`;
  const lines = [
    "---",
    'title: "Capability Registry"',
    'description: "Capability action URNs and status from the canonical TinyCloud node registry"',
    'icon: "list-tree"',
    "---",
    "",
    "{/* Generated by scripts/sync-capabilities.mjs. Do not edit by hand. */}",
    "",
    "This page is the source-attributed implementation reference for capability action names and status in the canonical `tinycloud-node` registry. For the authorization model behind these names, see [Capabilities](/concepts/capabilities).",
    "",
    "<Info>",
    `  Synced from canonical registry version ${registry.version} at [\`${sourceGitSha.slice(0, 7)}\`](${sourceUrl}) (source SHA-256 \`${sourceHash}\`). The registry contains ${counts.get("active") ?? 0} active actions, ${counts.get("deprecated-alias") ?? 0} deprecated aliases, and ${counts.get("reserved") ?? 0} reserved actions.`,
    "</Info>",
    "",
    "## Ability syntax",
    "",
    "An ability combines a service namespace and an action:",
    "",
    "```text",
    "tinycloud.{service}/{action}",
    "```",
    "",
    "The ability states **what** a delegate may do. The resource URI and capability caveats state **where** and under which constraints it may do it.",
    "",
    "## Statuses",
    "",
    "| Status | Meaning |",
    "| --- | --- |",
    "| Active | Accepted as an active protocol action. SDK availability and runtime effects vary by service. |",
    "| Deprecated alias | Accepted for compatibility and normalized to the listed canonical action. Use the canonical action in new integrations. |",
    "| Reserved | Recognized at the policy boundary but not dispatched to a service. Do not request reserved actions. |",
    "",
    "<Warning>",
    "  Registry inclusion describes the node's authorization boundary. It does not by itself guarantee a high-level SDK method, a dedicated side effect, or availability on every deployment. Treat this registry—not proposal-only whitepaper names—as the source of truth for action spelling, relationships, and status.",
    "</Warning>",
    "",
  ];

  for (const [service, capabilities] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(
      `## \`${service}\``,
      "",
      ...(SERVICE_NOTES[service] ? [...SERVICE_NOTES[service], ""] : []),
      "| Ability | Status | Relationship | Registry note |",
      "| --- | --- | --- | --- |",
    );
    for (const capability of [...capabilities].sort((a, b) => a.urn.localeCompare(b.urn))) {
      lines.push(
        `| \`${capability.urn}\` | ${capability.status} | ${relationship(capability)} | ${notes(capability)} |`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## Related documentation",
    "",
    "- [Capabilities](/concepts/capabilities) explains delegation, attenuation, and validation.",
    "- [Delegations & Sharing](/guides/delegations) shows how to grant and use capabilities.",
    "- [App manifests](/concepts/app-manifests) describes how applications request capabilities during sign-in.",
    "",
  );
  return lines.join("\n");
}

const { raw, sourceGitSha } = await loadRegistry();
const registry = JSON.parse(raw);
validate(registry);
const sourceHash = createHash("sha256").update(raw).digest("hex");
const output = render({ registry, sourceGitSha, sourceHash });

if (CHECK) {
  const current = await readFile(OUTPUT_PATH, "utf8").catch(() => "");
  if (current !== output) {
    console.error("Capability reference is stale. Run `npm run sync-capabilities`.");
    process.exit(1);
  }
  console.log("Capability reference is up to date.");
} else {
  await mkdir(dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, output);
  console.log(`Wrote ${OUTPUT_PATH}`);
}
