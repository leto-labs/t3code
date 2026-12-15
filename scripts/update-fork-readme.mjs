import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const root = new URL("../", import.meta.url);
const readmePath = new URL("README.md", root);
const startMarker = "<!-- fork-features:start -->";
const endMarker = "<!-- fork-features:end -->";
const indexSubject = "docs(readme): list fork features and commit index";

function git(...args) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function upstreamTag() {
  const tags = git("tag", "--merged", "HEAD", "--sort=-version:refname");
  const newest = tags.split("\n").find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  if (!newest) {
    throw new Error("No upstream release tag is reachable from HEAD. Pass a base ref explicitly.");
  }
  return newest;
}

function githubRepository() {
  const fallback = "leto-labs/t3code";
  try {
    const origin = git("remote", "get-url", "origin");
    const match =
      /^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+\/[\w.-]+?)\/?$/i.exec(
        origin,
      );
    return match?.[1]?.replace(/\.git$/, "") ?? fallback;
  } catch {
    return fallback;
  }
}

function featureIndex(base) {
  const repository = githubRepository();
  const log = git("log", "--reverse", "--format=%H%x1f%s", `${base}..HEAD`, "--");
  const headers = ["#", "Commit", "Summary"];
  const rows = [headers];
  const widths = headers.map((header) => Math.max(3, header.length));
  for (const entry of log ? log.split("\n") : []) {
    const [full, subject] = entry.split("\x1f", 2);
    const short = full.slice(0, 11);
    if (subject !== indexSubject) {
      const summary = subject.replaceAll("\\", "\\\\").replaceAll("|", "\\|");
      const row = [
        String(rows.length),
        `[\`${short}\`](https://github.com/${repository}/commit/${full})`,
        summary,
      ];
      rows.push(row);
      row.forEach((cell, index) => {
        widths[index] = Math.max(widths[index], cell.length);
      });
    }
  }
  const commitCount = rows.length - 1;
  const commitLabel = commitCount === 1 ? "commit" : "commits";
  const table = rows.map(
    (row) => `| ${row.map((cell, index) => cell.padEnd(widths[index])).join(" | ")} |`,
  );
  table.splice(1, 0, `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`);
  return [
    startMarker,
    "",
    "## Fork additions",
    "",
    `Features and fixes maintained on top of upstream \`${base}\` (\`${commitCount}\` ${commitLabel}):`,
    "",
    ...table,
    "",
    endMarker,
  ].join("\n");
}

function updateReadme(readme, index) {
  const start = readme.indexOf(startMarker);
  const end = readme.indexOf(endMarker);
  if (start === -1 && end === -1) {
    return `${readme.trimEnd()}\n\n${index}\n`;
  }
  if (
    start === -1 ||
    end < start ||
    readme.indexOf(startMarker, start + startMarker.length) !== -1 ||
    readme.indexOf(endMarker, end + endMarker.length) !== -1
  ) {
    throw new Error("README.md has invalid fork feature index markers.");
  }
  return `${readme.slice(0, start)}${index}${readme.slice(end + endMarker.length)}`;
}

try {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const refs = args.filter((arg) => arg !== "--check");
  if (refs.length > 1 || refs.some((ref) => ref.startsWith("-"))) {
    throw new Error("Usage: node scripts/update-fork-readme.mjs [base-ref] [--check]");
  }

  const readme = NodeFS.readFileSync(readmePath, "utf8");
  const updated = updateReadme(readme, featureIndex(refs[0] ?? upstreamTag()));
  if (updated !== readme) {
    if (check) {
      console.error("The README.md fork feature index is out of date.");
      process.exitCode = 1;
    } else {
      NodeFS.writeFileSync(readmePath, updated);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
