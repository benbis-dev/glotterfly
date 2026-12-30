/* global chrome, document */
const out = document.getElementById("out");
for (const kind of ["hello", "status", "translate"]) {
  document.getElementById(kind).addEventListener("click", async () => {
    const response = await chrome.runtime.sendMessage({ kind });
    out.textContent = JSON.stringify(response, null, 2);
  });
}
