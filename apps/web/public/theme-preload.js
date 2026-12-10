/* Frame-0 主题预载：在 <body> 解析前同步落 data-theme 与纸面底色，
 * 取值优先级为 Tauri 注入的 window.__CONFLUX_BOOT_THEME__（跨 origin 可靠）
 * 或上次会话写入的 localStorage("conflux.boot-theme")，缺省回到默认暗黑。 */
(function () {
  var mode = "dark";
  var bg = "#09090b";
  try {
    var raw = window.__CONFLUX_BOOT_THEME__ || window.localStorage.getItem("conflux.boot-theme");
    if (raw) {
      var parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && parsed.mode === "light") mode = "light";
      if (parsed && /^#[0-9a-f]{6}$/i.test(String(parsed.bg))) bg = String(parsed.bg);
    }
  } catch (e) {
    /* fall back to dark defaults */
  }
  var root = document.documentElement;
  root.dataset.theme = mode;
  root.style.backgroundColor = bg;
})();
