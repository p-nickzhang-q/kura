import { describe, expect, test } from "bun:test";
import { createIpcApi } from "../apps/desktop/src/api/ipc";

/** `KuraApi` 的桌面实现必须逐字转发 preload 桥, 不改任何桌面行为。 */
describe("KuraApi ipc 实现", () => {
  test("转发 bridge、addLibrary 忽略 root、imageUrl 保持 kura-res/file、能力位", async () => {
    const calls: { name: string; args: unknown[] }[] = [];
    const fake = new Proxy(
      {},
      {
        get: (_target, prop: string) => {
          return (...args: unknown[]) => {
            calls.push({ name: prop, args });
            if (prop.startsWith("on")) return () => undefined;
            if (prop === "addLibrary") return Promise.resolve({ id: 1, name: "x", root: "/x", template: "", domain: "av" });
            if (prop === "library:list" || prop === "libraries") return Promise.resolve([]);
            if (prop === "relocateLibrary") return Promise.resolve({ cancelled: false, applied: true });
            if (prop === "syncNfo") return Promise.resolve({ dryRun: false });
            return Promise.resolve({ ok: true });
          };
        },
      },
    ) as unknown as KuraBridge;

    const api = createIpcApi(fake);
    expect(api.transport).toBe("ipc");
    expect(api.hasToken).toBe(true);

    const caps = await api.capabilities();
    expect(caps.revealInFolder).toBe(true);
    expect(caps.organizeAvailable).toBe(true);
    expect(caps.organizeReason).toBeNull();

    expect(api.imageUrl("kura-res://local/abc.jpg?v=1")).toBe("kura-res://local/abc.jpg?v=1");
    expect(api.imageUrl("kura-file://local/abc.jpg")).toBe("kura-file://local/abc.jpg");
    expect(api.imageUrl(null)).toBeNull();

    // root 只在 HTTP 传输使用; 桌面仍弹系统目录框 (只传 domain)
    await api.addLibrary("video", "/nas/video");
    expect(calls.at(-1)).toEqual({ name: "addLibrary", args: ["video"] });

    await api.relocateLibrary(7, "/new-root");
    expect(calls.at(-1)).toEqual({ name: "relocateLibrary", args: [7, "/new-root"] });

    await api.syncNfo({ libraryId: 7, apply: true });
    expect(calls.at(-1)).toEqual({ name: "syncNfo", args: [{ libraryId: 7, apply: true }] });

    // 桌面专属窗口控制仍走原通道
    await api.minimizeWindow();
    expect(calls.at(-1)).toEqual({ name: "minimizeWindow", args: [] });
    await api.toggleMaximizeWindow();
    expect(calls.at(-1)).toEqual({ name: "toggleMaximizeWindow", args: [] });

    // 事件订阅返回原桥的退订函数
    let unsubscribed = false;
    const eventApi = createIpcApi(
      new Proxy(
        {},
        {
          get: (_t, prop: string) => {
            if (prop === "onScanEvent") return (cb: (event: unknown) => void) => {
              cb({ type: "file.added", path: "/x.mp4" });
              return () => {
                unsubscribed = true;
              };
            };
            return () => Promise.resolve({});
          },
        },
      ) as unknown as KuraBridge,
    );
    const seen: unknown[] = [];
    const off = eventApi.onScanEvent((event) => seen.push(event));
    expect(seen).toEqual([{ type: "file.added", path: "/x.mp4" }]);
    off();
    expect(unsubscribed).toBe(true);

    await expect(api.fsList("/")).rejects.toThrow("系统目录选择框");
  });
});
