<script setup lang="ts">
import { inject, onMounted, ref } from "vue";
import { KURA_API_KEY } from "../api/context";
import type { KuraFsEntry } from "../api/types";

/**
 * 浏览器端的目录选择器 (ADR 0017 决策 4): 走服务端 GET /api/fs/list,
 * 限制在 KURA_BROWSE_ROOTS / 已配置库根内; 也允许手填逻辑路径。
 * 桌面端不用它 —— 桌面仍弹 Electron 的系统目录对话框。
 */
const props = defineProps<{ title: string; initialPath?: string }>();
const emit = defineEmits<{ pick: [path: string]; close: [] }>();

const api = inject(KURA_API_KEY)!;
const current = ref("");
const roots = ref<string[]>([]);
const dirs = ref<KuraFsEntry[]>([]);
const pathInput = ref(props.initialPath ?? "");
const busy = ref(false);
const error = ref<string | null>(null);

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

function parent(): void {
  const value = current.value.replace(/[\\/]+$/, "");
  const index = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  if (index <= 0) return;
  void load(value.slice(0, index));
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
      <div class="picker-path">
        <button type="button" :disabled="busy || !current" title="上一级" @click="parent">↑</button>
        <input v-model="pathInput" type="text" spellcheck="false" aria-label="目录路径" @keyup.enter="go" />
        <button type="button" :disabled="busy" @click="go">前往</button>
      </div>
      <p v-if="error" class="picker-error">{{ error }}</p>
      <p v-if="roots.length > 0" class="picker-roots muted">
        允许范围: <code v-for="root in roots" :key="root">{{ root }}</code>
      </p>
      <div class="picker-body">
        <div v-if="busy" class="muted">正在读取目录…</div>
        <template v-else>
          <div v-if="dirs.length === 0" class="muted">这个目录下没有子目录。</div>
          <button
            v-for="dir in dirs"
            :key="dir.path"
            type="button"
            class="picker-dir"
            :title="dir.path"
            @click="enter(dir)"
          >
            📁 {{ dir.name }}
          </button>
        </template>
      </div>
      <footer class="picker-foot">
        <span class="muted picker-current" :title="current">{{ current || "—" }}</span>
        <button type="button" :disabled="!pathInput.trim() || busy" @click="pickTyped">使用输入路径</button>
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
  width: min(680px, 100%);
  max-height: min(640px, calc(100vh - 40px));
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
}
.icon-btn {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 16px;
}
.picker-path {
  display: flex;
  gap: 6px;
}
.picker-path input {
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
}
.picker-body {
  flex: 1;
  min-height: 140px;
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
.picker-dir {
  text-align: left;
  border-color: transparent !important;
  background: transparent !important;
  padding: 6px 8px !important;
}
.picker-dir:hover {
  background: #1d222c !important;
}
.picker-error {
  color: #f0b35b;
  margin: 0;
  font-size: 12px;
}
.picker-roots {
  margin: 0;
  font-size: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.picker-roots code {
  background: #0f1115;
  padding: 1px 4px;
  border-radius: 4px;
}
.picker-foot {
  display: flex;
  gap: 8px;
  align-items: center;
}
.picker-current {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}
</style>
