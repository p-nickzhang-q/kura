<script setup lang="ts">
import { ref } from "vue";

/** 浏览器首屏 token 门禁 (无 token / token 无效时给明确提示; 数据路由仍 404)。 */
const props = defineProps<{ state: "checking" | "missing" | "invalid" }>();
const emit = defineEmits<{ submit: [token: string] }>();

const draft = ref("");

function submit(): void {
  const token = draft.value.trim();
  if (!token) return;
  emit("submit", token);
}
</script>

<template>
  <div class="token-gate">
    <div class="token-card">
      <h1>Kura</h1>
      <template v-if="props.state === 'checking'">
        <p>正在校验访问 token…</p>
      </template>
      <template v-else>
        <p class="warn">
          {{ props.state === "missing" ? "缺少访问 token" : "访问 token 无效" }}
        </p>
        <p class="muted">
          用 <code>http://&lt;服务器&gt;:&lt;端口&gt;/?token=&lt;访问 token&gt;</code> 打开，
          或把访问 token 粘贴到这里。token 能在服务器的 <code>config.json</code>（0600）或
          <code>KURA_TOKEN</code> 环境变量里找到。
        </p>
        <form class="token-form" @submit.prevent="submit">
          <input v-model="draft" type="password" placeholder="访问 token" aria-label="访问 token" autocomplete="off" />
          <button type="submit" class="primary" :disabled="!draft.trim()">进入</button>
        </form>
        <p class="muted hint">
          token 保存在本浏览器里；关掉重开仍有效，清除站点数据或更换 token 后需重填。
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.token-gate {
  display: grid;
  place-items: center;
  height: 100%;
  padding: 24px;
  box-sizing: border-box;
}
.token-card {
  width: min(520px, 100%);
  padding: 24px;
  border: 1px solid #2a2f3a;
  border-radius: 10px;
  background: #171a21;
  color: #e6e8ec;
}
.token-card h1 {
  margin: 0 0 12px;
  font-size: 20px;
  letter-spacing: 1px;
}
.token-card p {
  margin: 8px 0;
  line-height: 1.5;
  font-size: 13px;
}
.token-card .warn {
  color: #f0b35b;
  font-weight: 600;
}
.token-card .muted {
  color: #9aa3b2;
}
.token-card code {
  color: #d7dce5;
  background: #0f1115;
  padding: 1px 4px;
  border-radius: 4px;
}
.token-form {
  display: flex;
  gap: 8px;
  margin-top: 14px;
}
.token-form input {
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid #2a2f3a;
  background: #0f1115;
  color: #e6e8ec;
}
.token-form button {
  padding: 8px 16px;
  border-radius: 6px;
  border: 1px solid #3b82f6;
  background: #2563eb;
  color: white;
  cursor: pointer;
}
.token-form button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
