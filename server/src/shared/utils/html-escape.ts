const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

// Output-time escaping for interpolation into email HTML. Input-time
// sanitizeString (xss) only covers some fields, and names, titles and reasons
// reach the templates unfiltered, so the template is the last safe place.
export function escapeHtml(value: string | null | undefined): string {
  return (value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}
