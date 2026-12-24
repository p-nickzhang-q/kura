// 发版前同步版本号: 4 个 package.json + CLI 里手写的 VERSION 常量。
// 用法: node scripts/bump-version.mjs 0.2.0
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];

if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error("用法: node scripts/bump-version.mjs <x.y.z>");
  process.exit(2);
}

const manifests = [
  "package.json",
  "apps/desktop/package.json",
  "packages/core/package.json",
  "packages/cli/package.json",
  "packages/server/package.json",
];

const touched = [];
for (const relative of manifests) {
  const path = join(root, relative);
  const before = readFileSync(path, "utf8");
  const after = before.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`);
  if (after !== before) {
    writeFileSync(path, after);
    touched.push(relative);
  }
}

const versionFile = join(root, "packages/cli/src/version.ts");
const before = readFileSync(versionFile, "utf8");
const after = before.replace(/VERSION = "[^"]*"/, `VERSION = "${version}"`);
if (after !== before) {
  writeFileSync(versionFile, after);
  touched.push("packages/cli/src/version.ts");
}

const serverVersionFile = join(root, "packages/server/src/version.ts");
const serverBefore = readFileSync(serverVersionFile, "utf8");
const serverAfter = serverBefore.replace(/SERVER_VERSION = "[^"]*"/, `SERVER_VERSION = "${version}"`);
if (serverAfter !== serverBefore) {
  writeFileSync(serverVersionFile, serverAfter);
  touched.push("packages/server/src/version.ts");
}

// 镜像元数据默认版本 (docker-compose 也读同一个版本号)
const dockerfile = join(root, "packages/server/Dockerfile");
const dockerBefore = readFileSync(dockerfile, "utf8");
const dockerAfter = dockerBefore.replace(/^ARG KURA_VERSION=.*$/m, `ARG KURA_VERSION=${version}`);
if (dockerAfter !== dockerBefore) {
  writeFileSync(dockerfile, dockerAfter);
  touched.push("packages/server/Dockerfile");
}

const composeFile = join(root, "packages/server/docker-compose.yml");
const composeBefore = readFileSync(composeFile, "utf8");
const composeAfter = composeBefore.replace(/\$\{KURA_VERSION:-[^}]+\}/g, `\${KURA_VERSION:-${version}}`);
if (composeAfter !== composeBefore) {
  writeFileSync(composeFile, composeAfter);
  touched.push("packages/server/docker-compose.yml");
}

console.log(touched.length > 0 ? `已更新到 ${version}:\n${touched.map((f) => `  ${f}`).join("\n")}` : `已经是 ${version}`);
