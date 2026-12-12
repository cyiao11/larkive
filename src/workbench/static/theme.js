// Runs before the first paint: the theme chosen with the toggle, else the system's.
"use strict";
try {
  const theme = localStorage.getItem("larkive-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Storage blocked: follow the system.
}
document.documentElement.classList.add("js");
