// Theme before first paint: dark is the default; only an explicit
// ame_theme_v2 choice overrides it (the old ame_theme key is ignored).
// Externalized from the identical inline head script on every page so
// CSP script-src needs no 'unsafe-inline' and no per-page hashes.
// Loaded synchronously (no defer) in <head>, exactly where the inline
// copy ran, so there is no flash of the wrong theme.
try{var t=localStorage.getItem("ame_theme_v2");if(t!=="dark"&&t!=="light")t="dark";document.documentElement.dataset.theme=t;var m=document.getElementById("theme-color");if(m)m.setAttribute("content",t==="dark"?"#0a0a0c":"#f7f7f5");}catch(e){document.documentElement.dataset.theme="dark";}
