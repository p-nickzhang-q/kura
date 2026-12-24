import { createApp } from "vue";
import App from "./App.vue";
import { createKuraApi, KURA_API_KEY } from "./api";
import { bootstrapTokenFromLocation } from "./api/token";

/**
 * 渲染层入口: 运行时探测 preload 的 kura 桥 → ipc, 否则 → http (ADR 0017 P3)。
 * 浏览器首屏先从 `?token=` / sessionStorage 取访问 token; 桌面端直接用 preload 的 kura 桥。
 */
const api = createKuraApi({ token: bootstrapTokenFromLocation() ?? "" });
const app = createApp(App);
app.provide(KURA_API_KEY, api);
app.mount("#app");
