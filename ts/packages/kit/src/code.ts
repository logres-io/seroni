import { h, id, safeUrl, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { cls, spread } from "./kit.ts";

const CODE_KINDS = ["app", "subdomain", "aggregate", "event"] as const;

/** The colour class of segment `i` (the fourth and later are "event"). */
function codeKind(i: number): string {
  return CODE_KINDS[Math.min(i, CODE_KINDS.length - 1)]!;
}

/** code-chips.md's props. */
export interface CodeChipsProps {
  /** Split on ":"; each segment is escaped. */
  readonly code: string;
  /** Attributes of the segment at the same position (a live preview binds data-text to a signal). */
  readonly segmentAttrs?: readonly Attrs[];
  readonly class?: string;
}

/** code-chips.md: an event-type code as coloured segments. */
export function CodeChips(p: CodeChipsProps): Html {
  const segments: Child[] = [];
  p.code.split(":").forEach((seg, i) => {
    if (i > 0) segments.push(h("span", { class: "fc-code-sep" }, ":"));
    const extra = p.segmentAttrs !== undefined && i < p.segmentAttrs.length ? p.segmentAttrs[i] : undefined;
    segments.push(h("span", spread({ class: `fc-code-seg ${codeKind(i)}` }, extra), seg));
  });
  return h("span", { class: cls("fc-code", p.class) }, ...segments);
}

/** code-block.md's props. */
export interface CodeBlockProps {
  readonly id?: string;
  readonly label?: string;
  readonly class?: string;
}

/** code-block.md: code on a dark, scrollable, focusable panel. The children are the code (text, or highlighter spans). */
export function CodeBlock(p: CodeBlockProps, ...children: Child[]): Html {
  return h(
    "pre",
    {
      id: p.id ? id(p.id) : undefined,
      class: cls("fc-code-block", p.class),
      tabindex: "0",
      "aria-label": p.label === undefined || p.label === "" ? undefined : p.label,
    },
    h("code", null, ...children),
  );
}

/** code-block.md's copy action: the expression that copies the text of the element with this id to the clipboard. */
export function copyText(elementId: string): string {
  return `navigator.clipboard.writeText(document.getElementById('${id(elementId)}').textContent)`;
}

const TEXTAREA_CLASSES =
  "field-sizing-content min-h-16 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

/** code-editor.md's props. */
export interface CodeEditorProps {
  readonly id?: string;
  readonly name?: string;
  /** The initial text. */
  readonly value?: string;
  /** "json", "yaml" or empty (plain text). */
  readonly language?: string;
  readonly readOnly?: boolean;
  readonly label?: string;
  readonly rows?: number;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** code-editor.md: a textarea the `<fc-code-editor>` element replaces with a CodeMirror editor. */
export function CodeEditor(p: CodeEditorProps): Html {
  return h(
    "fc-code-editor",
    {
      class: cls("block", p.class),
      language: p.language ? p.language : undefined,
      readonly: p.readOnly === true,
    },
    h(
      "textarea",
      spread(
        {
          class: `${TEXTAREA_CLASSES} font-mono`,
          id: p.id ? p.id : undefined,
          name: p.name ? p.name : undefined,
          "aria-label": p.label ? p.label : undefined,
          rows: p.rows !== undefined && p.rows > 0 ? p.rows : undefined,
          readonly: p.readOnly === true,
          spellcheck: "false",
          "aria-invalid": p.invalid ? "true" : undefined,
          "aria-describedby": p.describedBy ? p.describedBy : undefined,
        },
        p.attrs,
      ),
      p.value,
    ),
  );
}

/** diagram.md's props. */
export interface DiagramProps {
  /** Names the diagram for assistive technology. */
  readonly label?: string;
  /** The URL of the Mermaid bundle. */
  readonly bundle?: string;
  readonly class?: string;
}

/** diagram.md: Mermaid source drawn by the `<fc-diagram>` element, the source kept below. The children are the source. */
export function Diagram(p: DiagramProps, ...children: Child[]): Html {
  return withContext((cx) =>
    h(
      "fc-diagram",
      { class: cls("block", p.class), "data-bundle": safeUrl(p.bundle ?? "") },
      h("div", {
        class: "fc-diagram-view overflow-auto rounded-md border border-border bg-card p-4 [&_svg]:mx-auto [&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full",
        role: "img",
        "aria-label": p.label ?? "",
        hidden: true,
        "data-ignore": true,
      }),
      h(
        "details",
        { class: "mt-3 text-sm" },
        h("summary", { class: "cursor-pointer text-muted-foreground" }, cx.messages.t("kit.diagram.source")),
        h(
          "pre",
          { class: "fc-code-block mt-2", tabindex: "0", "aria-label": cx.messages.t("kit.diagram.source_label", { label: p.label ?? "" }) },
          h("code", null, ...children),
        ),
      ),
    ),
  );
}
