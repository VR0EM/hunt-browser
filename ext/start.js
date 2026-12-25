// A sidebar may only open after a click. The service clicks here once at startup and closes this tab again.
let win;
chrome.windows.getCurrent().then((w) => {
  win = w;
  document.title = "ready";
});
document.getElementById("open").onclick = () =>
  chrome.sidePanel.open({ windowId: win.id }).then(
    () => {
      document.title = "open";
    },
    (e) => {
      document.title = `error: ${e.message}`;
    },
  );
