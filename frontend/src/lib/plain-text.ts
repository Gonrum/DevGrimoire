/**
 * Turns markdown into a short plain-text excerpt for compact previews
 * (Kanban cards, list rows). Not a parser: it drops the common syntax so the
 * text reads naturally and collapses all whitespace into single spaces.
 */
export function markdownToPlainText(markdown: string): string {
  return markdown
    // Fenced code blocks carry no useful preview text.
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/~~~[\s\S]*?(~~~|$)/g, ' ')
    // Images first (otherwise the link rule leaves a stray "!"), then links.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Reference-style links: [text][ref] -> text
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    // Line-level markers: headings, quotes, list bullets, numbered lists, rules.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, ' ')
    // Emphasis and strikethrough.
    // Underscore forms only at word boundaries, so snake_case names survive.
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(^|[^\w])__(.+?)__(?![\w])/g, '$1$2')
    .replace(/\*(\S(?:.*?\S)?)\*/g, '$1')
    .replace(/(^|[^\w])_(\S(?:.*?\S)?)_(?![\w])/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
