import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@kura/core";
import { SERVER_VERSION } from "../src/version";

/**
 * ADR 0017 P4: 镜像元数据/入口脚本与版本号、schema 版本绑定。
 * 改版本 (bump-version) 或加迁移 (schema.ts) 而忘了同步 Dockerfile 时, 这里会挡住。
 */
const serverDir = join(import.meta.dir, "..");
const dockerfile = readFileSync(join(serverDir, "Dockerfile"), "utf8");
const compose = readFileSync(join(serverDir, "docker-compose.yml"), "utf8");
const entrypoint = readFileSync(join(serverDir, "entrypoint.sh"), "utf8");

describe("Dockerfile / compose / entrypoint (P4)", () => {
  test("镜像标签: 版本与 schema 版本与环境绑定", () => {
    expect(dockerfile).toContain(`ARG KURA_VERSION=${SERVER_VERSION}`);
    expect(dockerfile).toContain(`ARG KURA_SCHEMA_VERSION=${SCHEMA_VERSION}`);
    expect(dockerfile).toContain('org.opencontainers.image.version="${KURA_VERSION}"');
    expect(dockerfile).toContain('kura.schema-version="${KURA_SCHEMA_VERSION}"');
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/kura-entrypoint"]');
  });

  test("entrypoint: /data chown 后 setpriv 降权 + exec; 不动媒体卷", () => {
    expect(entrypoint).toContain('PUID="${PUID:-1000}"');
    expect(entrypoint).toContain('PGID="${PGID:-1000}"');
    expect(entrypoint).toContain('chown -R "$PUID:$PGID" "$data_dir"');
    expect(entrypoint).toContain("setpriv");
    expect(entrypoint).toContain('exec setpriv');
    expect(entrypoint).toContain('exec "$@"');
    expect(entrypoint).not.toContain("chown -R \"$PUID:$PGID\" /media");
  });

  test("compose 样例: PUID/PGID、KURA_BROWSE_ROOTS=/media、端口、卷、restart、只读卷示例", () => {
    expect(compose).toContain("PUID:");
    expect(compose).toContain("PGID:");
    expect(compose).toContain("KURA_BROWSE_ROOTS: /media");
    expect(compose).toContain('"48620:8080"');
    expect(compose).toContain("kura-data:/data");
    expect(compose).toContain(":/media");
    expect(compose).toContain("restart: unless-stopped");
    expect(compose).toContain(":ro");
    expect(compose).toContain("pathMappings");
  });
});
