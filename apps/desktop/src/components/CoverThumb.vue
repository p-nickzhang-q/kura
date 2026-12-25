<script setup lang="ts">
import { ref, watch } from "vue";

/**
 * 封面图 + 加载失败回退到首字占位。
 *
 * 以前只判断「有没有 coverUrl」, 但 URL 在文件被清理/搬走/盘没挂时会 404,
 * 界面上就是一屏裂图。这里统一在 error 时换回占位 (标题首字), 列表 / 海报墙 /
 * 命令面板共用一套, 不再各写一份 v-if。
 */
const props = defineProps<{
  src: string | null;
  alt: string;
  initial: string;
  imgClass?: string;
  blankClass?: string;
}>();

const failed = ref(false);
// 卡片被复用去显示另一条时 (翻页 / 复用节点), 新 URL 要重新给图片一次机会
watch(
  () => props.src,
  () => {
    failed.value = false;
  },
);
</script>

<template>
  <img
    v-if="src && !failed"
    :class="imgClass"
    :src="src"
    :alt="alt"
    loading="lazy"
    decoding="async"
    @error="failed = true"
  />
  <span v-else :class="blankClass" aria-hidden="true">{{ initial }}</span>
</template>
