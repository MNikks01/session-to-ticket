import { z } from "zod";

/** rrweb's event envelope; `data` is read defensively by the analyzer, since it is untrusted client input. */
export const RrwebEvent = z.object({ type: z.number().int(), timestamp: z.number(), data: z.unknown() });
export type RrwebEvent = z.infer<typeof RrwebEvent>;

export const EventType = { FullSnapshot: 2, IncrementalSnapshot: 3, Meta: 4, Custom: 5, Plugin: 6 } as const;
export const Source = { Mutation: 0, MouseInteraction: 2, Input: 5 } as const;
export const MouseInteraction = { Click: 2 } as const;
const NodeType = { Element: 2, Text: 3 } as const;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
export const rec = (v: unknown): Rec | undefined => (isRec(v) ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface NodeInfo {
  tag: string;
  label: string;
  /** Form fields: a click on one is focusing it, not an action, so it is never a dead click. */
  field: boolean;
}

const clip = (s: string, n = 60) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Text under a node, from rrweb's serialized tree (stops early; labels are short). */
function text(node: Rec, depth = 0): string {
  if (num(node.type) === NodeType.Text) return str(node.textContent) ?? "";
  if (depth > 6) return "";
  let out = "";
  for (const child of arr(node.childNodes)) {
    const c = rec(child);
    if (c) out += ` ${text(c, depth + 1)}`;
    if (out.length > 120) break;
  }
  return out;
}

/** A human label for an element: aria-label, visible text, alt, placeholder, name or id. Never an input's value. */
function describe(node: Rec): NodeInfo {
  const tag = (str(node.tagName) ?? "element").toLowerCase();
  const attrs = rec(node.attributes) ?? {};
  const field = ["input", "textarea", "select"].includes(tag) || attrs.contenteditable === "true";
  const name =
    str(attrs["aria-label"]) ||
    (field ? "" : clip(text(node))) ||
    str(attrs.alt) ||
    str(attrs.placeholder) ||
    str(attrs.name) ||
    (str(attrs.id) ? `#${str(attrs.id)}` : "");
  const role = str(attrs.role);
  const kind = tag === "a" ? "link" : tag === "button" || role === "button" ? "button" : tag;
  return { tag, label: name ? `${kind} "${clip(name)}"` : kind, field };
}

/** Indexes element nodes from a full snapshot or a mutation's added subtree, by rrweb node id. */
export function indexNodes(root: unknown, into: Map<number, NodeInfo>): void {
  const stack: unknown[] = [root];
  while (stack.length) {
    const node = rec(stack.pop());
    if (!node) continue;
    const id = num(node.id);
    if (id !== undefined && num(node.type) === NodeType.Element) into.set(id, describe(node));
    for (const child of arr(node.childNodes)) stack.push(child);
  }
}

/**
 * A page path without query or fragment, with ids replaced, so /orders/1234 and /orders/987 are one page.
 * Query strings are dropped because they carry tokens and personal data.
 */
export function pageTemplate(href: string): string {
  let path: string;
  try {
    path = new URL(href).pathname;
  } catch {
    path = href.split(/[?#]/)[0] ?? "/";
  }
  return (
    path
      .split("/")
      .map((seg) =>
        /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg)
          ? ":id"
          : seg,
      )
      .join("/") || "/"
  );
}

/** An error or console message with numbers, ids and quoted values masked, so one bug groups across sessions. */
export function normalizeMessage(message: string): string {
  return clip(
    message
      .replace(/https?:\/\/\S+/g, "<url>")
      .replace(/(["'`]).*?\1/g, "<str>")
      .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
      .replace(/\d+/g, "<n>"),
    200,
  );
}
