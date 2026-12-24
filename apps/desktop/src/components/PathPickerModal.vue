<script setup lang="ts">
import { computed, inject, onMounted, ref } from "vue";
import { KURA_API_KEY } from "../api/context";
import type { KuraFsEntry } from "../api/types";
import { isSamePath, parentPath, pathBreadcrumbs } from "./pathPicker";

/**
 * 浏览器端的目录选择器 (ADR 0028 决策 4): 走服务端 GET /api/fs/list,
 * 限制在 KURA_BROWSE_ROOTS / 已配置库根内。
 *
 * 以文件夹浏览为主: 允许根快捷入口 + 可点面包屑 + 目录列表; 手输路径默认折叠,
 * 只在确实要直接跳转/输入时展开。桌面端不用它 —— 桌面仍弹 Electron 的系统目录对话框。
 */
const props = defineProps<{ title: string; initialPath?: string }>();
const emit = defineEmits<{ pick: [path: string]; close: [] }>();

const api = inject(KURA_API_KEY)!;
const current = ref("");
const roots = ref<string[]>([]);
const dirs = ref<KuraFsEntry[]>([]);
const pathInput = ref(props.initialPath ?? "");
const manualOpen = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);

const crumbs = computed(() => pathBreadcrumbs(current.value, roots.value));
const parent = computed(() => parentPath(current.value));

async function load(path?: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    const result = await api.fsList(path);
    current.value = result.path;
    roots.value = result.roots;
    dirs.value = result.dirs;
    pathInput.value = result.path;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

function go(): void {
  const target = pathInput.value.trim();
  if (!target) return;
  void load(target);
}

function enter(dir: KuraFsEntry): void {
  void load(dir.path);
}

function jump(target: string): void {
  void load(target);
}

function goParent(): void {
  if (!parent.value) return;
  void load(parent.value);
}

function refresh(): void {
  void load(current.value || pathInput.value.trim() || undefined);
}

function pickCurrent(): void {
  if (!current.value) return;
  emit("pick", current.value);
}

function pickTyped(): void {
  const target = pathInput.value.trim();
  if (!target) return;
  emit("pick", target);
}

function isRootActive(root: string): boolean {
  return Boolean(current.value) && isSamePath(root, current.value);
}

onMounted(() => {
  void load(props.initialPath || undefined);
});
</script>

<template>
  <div class="picker-scrim" @click.self="emit('close')">
    <div class="picker" role="dialog" aria-modal="true" :aria-label="props.title">
      <header class="picker-head">
        <strong>{{ props.title }}</strong>
        <button type="button" class="icon-btn" aria-label="关闭" @click="emit('close')">✕</button>
      </header>

      <div v-if="roots.length > 0" class="picker-roots">
        <span class="muted">浏览根</span>
        <button
          v-for="root in roots"
          :key="root"
          type="button"
          class="root-chip"
          :class="{ on: isRootActive(root) }"
          :disabled="busy"
          :title="root"
          @click="jump(root)"
        >
          {{ root }}
        </button>
      </div>

      <div class="picker-path">
        <button type="button" :disabled="busy || !parent" title="上一级" @click="goParent">↑ 上一级</button>
        <nav class="picker-breadcrumb" aria-label="当前路径">
          <template v-for="(crumb, index) in crumbs" :key="crumb.path">
            <span v-if="index > 0" class="crumb-sep">/</span>
            <button
              type="button"
              class="crumb"
              :class="{ current: index === crumbs.length - 1 }"
              :disabled="busy || index === crumbs.length - 1"
              :title="crumb.path"
              @click="jump(crumb.path)"
            >
              {{ crumb.label }}
            </button>
          </template>
          <span v-if="crumbs.length === 0" class="muted">{{ current || "—" }}</span>
        </nav>
        <button type="button" :disabled="busy" title="刷新当前目录" @click="refresh">刷新</button>
      </div>

      <div class="picker-manual">
        <button type="button" class="link-toggle" @click="manualOpen = !manualOpen">
          {{ manualOpen ? "收起手动输入" : "手动输入路径" }}
        </button>
        <div v-if="manualOpen" class="picker-manual-row">
          <input
            v-model="pathInput"
            type="text"
            spellcheck="false"
            aria-label="目录路径"
            placeholder="输入目录路径后按回车，或点「前往」"
            @keyup.enter="go"
          />
          <button type="button" :disabled="busy || !pathInput.trim()" @click="go">前往</button>
          <button
            type="button"
            :disabled="busy || !pathInput.trim()"
            title="不浏览, 直接使用输入的路径"
            @click="pickTyped"
          >
            使用此路径
          </button>
        </div>
      </div>

      <p v-if="error" class="picker-error" role="alert">{{ error }}</p>

      <div class="picker-body">
        <div v-if="busy" class="picker-loading muted">正在读取目录…</div>
        <template v-else-if="error && !current">
          <div class="picker-empty">
            <p>读取目录失败。可以点「刷新」重试，或检查路径 / 允许浏览的根目录。</p>
            <button type="button" :disabled="busy" @click="refresh">刷新</button>
          </div>
        </template>
        <template v-else>
          <div v-if="dirs.length === 0" class="picker-empty">
            <p>这个目录下没有子目录，可以直接选择当前目录，或先去 NAS 上建好文件夹再点刷新。</p>
            <button type="button" :disabled="busy" @click="refresh">刷新</button>
          </div>
          <button
            v-for="dir in dirs"
            :key="dir.path"
            type="button"
            class="picker-dir"
            :disabled="busy"
            :title="dir.path"
            @click="enter(dir)"
          >
            <span class="picker-dir-icon" aria-hidden="true">📁</span>
            <span class="picker-dir-name">{{ dir.name }}</span>
          </button>
        </template>
      </div>

      <footer class="picker-foot">
        <div class="picker-current">
          <span class="muted">当前目录</span>
          <code :title="current">{{ current || "—" }}</code>
        </div>
        <button type="button" class="primary" :disabled="!current || busy" @click="pickCurrent">选择当前目录</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.picker-scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.55);
  padding: 20px;
  box-sizing: border-box;
}
.picker {
  width: min(720px, 100%);
  max-height: min(680px, calc(100vh - 40px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: 10px;
  border: 1px solid #2a2f3a;
  background: #171a21;
  color: #e6e8ec;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
}
.picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.icon-btn {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 16px;
}
.picker-roots {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 12px;
}
.root-chip {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, monospace;
}
.root-chip.on {
  border-color: #3b82f6 !important;
  background: rgba(37, 99, 235, 0.22) !important;
}
.picker-path {
  display: flex;
  gap: 6px;
  align-items: center;
}
.picker-breadcrumb {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid #2a2f3a;
  background: #0f1115;
  min-height: 28px;
  max-height: 88px;
  overflow: auto;
}
.crumb {
  border: 0 !important;
  background: transparent !important;
  padding: 2px 5px !important;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}
.crumb:hover:not(:disabled) {
  background: #1d222c !important;
}
.crumb.current {
  color: #9fc0ff;
  opacity: 1 !important;
  cursor: default;
}
.crumb-sep {
  color: #6b7385;
  font-size: 12px;
}
.picker-manual {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.link-toggle {
  align-self: flex-start;
  border: 0 !important;
  background: transparent !important;
  padding: 0 !important;
  color: #8ab4ff;
  font-size: 12px;
}
.link-toggle:hover {
  text-decoration: underline;
}
.picker-manual-row {
  display: flex;
  gap: 6px;
}
.picker-manual-row input {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid #2a2f3a;
  background: #0f1115;
  color: inherit;
  font-family: ui-monospace, monospace;
}
.picker button {
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid #2a2f3a;
  background: #1d222c;
  color: inherit;
  cursor: pointer;
}
.picker button:disabled {
  opacity: 0.45;
  cursor: default;
}
.picker .primary {
  border-color: #3b82f6;
  background: #2563eb;
  color: white;
  font-weight: 600;
  padding: 8px 16px;
}
.picker-body {
  flex: 1;
  min-height: 160px;
  max-height: 360px;
  overflow: auto;
  border: 1px solid #2a2f3a;
  border-radius: 6px;
  padding: 6px;
  background: #0f1115;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.picker-loading {
  padding: 12px 8px;
}
.picker-dir {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  border-color: transparent !important;
  background: transparent !important;
  padding: 7px 8px !important;
}
.picker-dir:hover:not(:disabled) {
  background: #1d222c !important;
}
.picker-dir-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.picker-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 14px 10px;
  color: #8b93a7;
  font-size: 13px;
}
.picker-empty p {
  margin: 0;
  line-height: 1.6;
}
.picker-error {
  color: #f0b35b;
  margin: 0;
  font-size: 12px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid rgba(240, 179, 91, 0.35);
  background: rgba(240, 179, 91, 0.08);
  word-break: break-word;
}
.picker-foot {
  display: flex;
  gap: 8px;
  align-items: center;
}
.picker-current {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}
.picker-current code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, monospace;
  color: #e6e8ec;
}
</style>
