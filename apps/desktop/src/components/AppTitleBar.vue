<script setup lang="ts">
import { inject } from "vue";
import { KURA_API_KEY } from "../api/context";

/**
 * 自绘标题栏 (桌面 Electron frame:false 的三件事: 拖拽 / 窗口按钮 / 开发者工具)。
 * 浏览器传输没有 preload 的 kura 桥: 只保留品牌条占位, 隐藏所有窗口控制按钮。
 */
defineProps<{ busy: boolean; maximized: boolean }>();

const api = inject(KURA_API_KEY)!;
const isDesktop = api.transport === "ipc";

function openDevTools(): void {
  if (!isDesktop) return;
  void api.toggleDevTools();
}
function minimizeWindow(): void {
  if (!isDesktop) return;
  void api.minimizeWindow();
}
function toggleMaximizeWindow(): void {
  if (!isDesktop) return;
  void api.toggleMaximizeWindow();
}
function closeWindow(): void {
  if (!isDesktop) return;
  void api.closeWindow();
}
</script>

<template>
  <div class="titlebar">
    <span class="titlebar-brand">Kura</span>
    <div class="titlebar-drag" />
    <span v-if="busy" class="titlebar-status muted">{{ busy }}</span>
    <template v-if="isDesktop">
      <button type="button" class="titlebar-btn" title="开发者工具 (F12)" aria-label="开发者工具" @click="openDevTools">
        &lt;/&gt;
      </button>
      <button type="button" class="titlebar-btn" title="最小化" aria-label="最小化" @click="minimizeWindow">─</button>
      <button
        type="button"
        class="titlebar-btn"
        :title="maximized ? '还原' : '最大化'"
        :aria-label="maximized ? '还原窗口' : '最大化'"
        @click="toggleMaximizeWindow"
      >
        {{ maximized ? "❐" : "□" }}
      </button>
      <button type="button" class="titlebar-btn close" title="关闭" aria-label="关闭窗口" @click="closeWindow">✕</button>
    </template>
  </div>
</template>
