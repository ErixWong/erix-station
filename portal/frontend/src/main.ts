import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { i18n, ensureLocale } from './i18n';
import './style.css';

// #1270：先确保「当前语言」的语言表就绪再挂载。`en` 是动态 chunk——不等待的话 en 用户首屏会先闪一次
// fallback（中文）再切英文。`zh-CN` 是静态那一份，`ensureLocale` 立即 resolve，不增加中文用户的首屏等待。
// `ensureLocale` 的 promise 永不 reject，故用 `.finally` 也一定挂载。
void ensureLocale(i18n.global.locale.value).finally(() => {
  createApp(App).use(createPinia()).use(router).use(i18n).mount('#app');
});
