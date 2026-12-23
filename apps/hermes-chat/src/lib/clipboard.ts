/** Copy text, also where the Clipboard API is missing or refuses (http, WebView). */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Android's WebView can offer the API and still deny it.
    }
  }
  const fallback = document.createElement("textarea");
  fallback.value = text;
  fallback.readOnly = true; // no soft keyboard
  fallback.style.position = "fixed";
  fallback.style.opacity = "0";
  document.body.appendChild(fallback);
  try {
    fallback.select();
    if (!document.execCommand("copy")) throw new Error("Copy was refused");
  } finally {
    fallback.remove();
  }
}
