const themeScript = `
(() => {
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  let preference = "system";
  try {
    preference = localStorage.getItem("chatgpt2api-theme") || "system";
  } catch {}
  const apply = () => {
    const dark = preference === "dark" || (preference !== "light" && system.matches);
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    root.style.colorScheme = dark ? "dark" : "light";
    root.dataset.theme = preference;
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      meta.content = dark ? "#000000" : "#F5F5F7";
    });
  };
  apply();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", apply, { once: true });
  }
  system.addEventListener("change", apply);
  window.addEventListener("studio-theme", (event) => {
    preference = event.detail;
    apply();
    try { localStorage.setItem("chatgpt2api-theme", preference); } catch {}
  });
})();
`;

export function ThemeScript() {
  return <script dangerouslySetInnerHTML={{ __html: themeScript }} />;
}
