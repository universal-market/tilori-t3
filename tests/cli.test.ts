import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("check resolves only the T3 id, respects explicit selection and ignores project env files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tilori-t3-"));
  const thread = crypto.randomUUID();
  try {
    writeFileSync(
      join(dir, "t3"),
      `#!/bin/sh
[ "$*" = "thread show ${thread} --messages 0 --json" ] || exit 1
echo '{"thread":{"threadId":"${thread}"}}'
`,
      { mode: 0o700 },
    );
    writeFileSync(join(dir, ".env"), "T3CODE_THREAD_ID=" + thread);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: dir + ":" + process.env.PATH,
      CODEX_THREAD_ID: thread,
    };
    delete env.T3CODE_THREAD_ID;
    async function check(args: string[], vars: Record<string, string> = {}) {
      const proc = Bun.spawn([resolve("bin/tilori-t3"), "check", ...args], {
        env: { ...env, ...vars },
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      return [await proc.exited, (await new Response(proc.stdout).text()).trim()];
    }
    expect(await check([])).toEqual([1, ""]);
    expect(await check([], { T3CODE_THREAD_ID: thread })).toEqual([0, "ready"]);
    expect(await check([thread], { T3CODE_THREAD_ID: crypto.randomUUID() })).toEqual([0, "ready"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
