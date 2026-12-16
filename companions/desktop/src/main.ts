import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";

document.addEventListener("contextmenu", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const edit = target.closest("input, textarea, [contenteditable]");
  if (edit instanceof HTMLTextAreaElement && !edit.disabled) return;
  if (edit instanceof HTMLInputElement && !edit.disabled &&
      ["text", "search", "url", "email", "tel", "password", "number"].includes(edit.type)) return;
  if (edit instanceof HTMLElement && edit.isContentEditable) return;
  event.preventDefault();
});

createApp(App).use(createPinia()).mount("#app");
