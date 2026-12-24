import type { InjectionKey } from "vue";
import type { KuraApi } from "./types";

/** App.vue 与子组件通过 provide/inject 取同一份 KuraApi (测试不依赖 window)。 */
export const KURA_API_KEY: InjectionKey<KuraApi> = Symbol("kura-api");
